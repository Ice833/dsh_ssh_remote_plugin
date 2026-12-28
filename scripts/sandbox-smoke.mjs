/**
 * Offline smoke test for the dsh-ssh-remote sandbox fence.
 *
 *   node scripts/sandbox-smoke.mjs
 *
 * Covers two layers:
 *
 * 1. The pure helpers in `lib/sandbox.js` — mode resolution and the lexical
 *    path containment the fence compares with.
 * 2. The plugin mounted on a fake context that carries a fake
 *    `ctx.sandboxPolicy`, so the tools are exercised under each mode. The
 *    "proceeds" cases target an unreachable port on purpose: a transport error
 *    proves the call passed the fence, while a `FS_SANDBOX_DENIED` error proves
 *    the fence stopped it.
 *
 * No network access and no configured server are required.
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const sandbox = await import('../lib/sandbox.js')
const plugin = await import('../lib/index.js')

// ── pure helpers ────────────────────────────────────────────────────────────

assert.equal(sandbox.normalizePosixPath('/a/b/../c'), '/a/c')
assert.equal(sandbox.normalizePosixPath('/a/./b//c/'), '/a/b/c')
assert.equal(sandbox.normalizePosixPath('/../etc/passwd'), '/etc/passwd')
assert.equal(sandbox.normalizePosixPath('/'), '/')

assert.equal(sandbox.withinPosixPath('/srv/app', '/srv/app'), true)
assert.equal(sandbox.withinPosixPath('/srv/app', '/srv/app/src/main.ts'), true)
assert.equal(sandbox.withinPosixPath('/srv/app', '/srv/app/../etc/passwd'), false)
assert.equal(sandbox.withinPosixPath('/srv/app', '/srv/application'), false)
assert.equal(sandbox.withinPosixPath('/srv/app', '/etc/passwd'), false)
assert.equal(sandbox.withinPosixPath('/', '/etc/passwd'), true)

assert.equal(sandbox.withinLocalPath('/tmp/ws', '/tmp/ws'), true)
assert.equal(sandbox.withinLocalPath('/tmp/ws', '/tmp/ws/sub/file'), true)
assert.equal(sandbox.withinLocalPath('/tmp/ws', '/tmp/ws-other/file'), false)
assert.equal(sandbox.withinLocalPath('/tmp/ws', '/etc/passwd'), false)

assert.deepEqual(sandbox.FENCE_SETTINGS, ['inherit', 'off', 'read-only', 'workspace-write', 'danger-full-access'])
console.log('✔ lexical path containment agrees on roots, children and escapes')

// ── mode resolution ─────────────────────────────────────────────────────────

const policyFor = (mode, workspaceRoot = '/tmp/ws') => ({
  resolve: (request) => ({ mode, workspaceRoot, sessionId: request?.session?.id }),
})

assert.deepEqual(sandbox.resolveFenceMode('off', policyFor('read-only')), { mode: 'off', source: 'config' })
assert.deepEqual(sandbox.resolveFenceMode('read-only', policyFor('workspace-write')), { mode: 'read-only', source: 'config' })
assert.deepEqual(sandbox.resolveFenceMode('workspace-write', policyFor('read-only')), { mode: 'workspace-write', source: 'config' })
assert.deepEqual(sandbox.resolveFenceMode('inherit', undefined), { mode: 'danger-full-access', source: 'no-policy' })
assert.equal(sandbox.resolveFenceMode('inherit', policyFor('read-only')).mode, 'read-only')
assert.equal(sandbox.resolveFenceMode('inherit', policyFor('read-only')).source, 'session')
assert.equal(sandbox.resolveFenceMode('inherit', policyFor('workspace-write')).mode, 'workspace-write')
// An unknown setting falls back to inheriting rather than silently opening up.
assert.equal(sandbox.resolveFenceMode('nonsense', policyFor('read-only')).mode, 'read-only')
console.log('✔ mode resolution honours the row setting first and the Session policy second')

// ── per-mode permissions ────────────────────────────────────────────────────

const readOnly = sandbox.createFence({ setting: 'inherit', policy: policyFor('read-only') })
assert.equal(readOnly.mode, 'read-only')
assert.equal(readOnly.allows('read'), true)
assert.equal(readOnly.allows('connect'), true)
assert.equal(readOnly.allows('exec'), false)
assert.equal(readOnly.allows('write-remote'), false)
assert.equal(readOnly.allows('write-local'), false)

const writable = sandbox.createFence({ setting: 'inherit', policy: policyFor('workspace-write') })
assert.equal(writable.mode, 'workspace-write')
assert.equal(writable.allows('exec'), true)
assert.equal(writable.allows('write-remote'), true)

const wideOpen = sandbox.createFence({ setting: 'off', policy: policyFor('read-only') })
assert.equal(wideOpen.mode, 'off')
assert.equal(wideOpen.allows('exec'), true)
assert.equal(wideOpen.allows('write-remote'), true)

assert.throws(() => readOnly.assertAllows('exec', 'ssh_exec'), (error) => {
  assert.equal(error.code, 'FS_SANDBOX_DENIED')
  assert.match(error.message, /\[sandbox: remote access denied under read-only mode\]/)
  assert.match(error.message, /ssh_exec/)
  return true
})
assert.throws(() => writable.assertRemotePath('/srv/app', '/etc/passwd', 'ssh_write /etc/passwd'), (error) => {
  assert.equal(error.code, 'FS_SANDBOX_DENIED')
  assert.match(error.message, /outside the allowed root \/srv\/app/)
  return true
})
assert.doesNotThrow(() => writable.assertRemotePath('/srv/app', '/srv/app/file.txt', 'ssh_write'))
// An unresolvable path fails closed instead of comparing as `/`.
assert.throws(() => writable.assertRemotePath('/srv/app', '', 'ssh_write x'), /could not be resolved to an absolute remote path/)
assert.throws(() => writable.assertLocalPath('/etc/passwd', 'ssh_download'), /outside the Session's workspace root/)
assert.doesNotThrow(() => writable.assertLocalPath('/tmp/ws/out.txt', 'ssh_download'))
console.log('✔ each mode allows and refuses the right operations')

// ── the tools under each mode ───────────────────────────────────────────────

const dataDir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-ssh-fence-'))
const configFile = join(dataDir, 'servers.json')

/** Mount the plugin on a fake context whose sandbox policy reports `mode`. */
function mount(mode) {
  const registered = []
  const policy = {
    resolve: (request) => ({ mode, workspaceRoot: '/tmp/dsh-ssh-fence-root', sessionId: request?.session?.id }),
  }
  const fakeCtx = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    effect(callback) {
      const disposer = callback()
      return () => disposer?.()
    },
    inject(names, callback) {
      if (names.includes('sandboxPolicy')) callback({ sandboxPolicy: policy })
    },
    get(name) {
      return name === 'sandboxPolicy' ? policy : undefined
    },
  }
  plugin.apply(fakeCtx, { dataDir })
  const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
  return byName
}

/** An execution context that looks like an agent call. */
const agentExec = { agent: { session: { id: 'session-1' } } }

/** Assert that a call was stopped by the fence rather than by the network. */
async function assertDenied(promise, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'FS_SANDBOX_DENIED', `expected a sandbox denial, got: ${error.message}`)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

/** Assert that a call got past the fence and failed on the unreachable port. */
async function assertPassedFence(promise) {
  await assert.rejects(promise, (error) => {
    assert.notEqual(error.code, 'FS_SANDBOX_DENIED', `expected to pass the fence, got: ${error.message}`)
    assert.match(error.message, /failed for nobody@127\.0\.0\.1:2/)
    return true
  })
}

// The server declares a writable root, so the path check needs no network.
const { writeFileSync } = await import('node:fs')
writeFileSync(configFile, JSON.stringify({
  default: 'fenced',
  servers: {
    fenced: { host: '127.0.0.1', port: 2, user: 'nobody', auth: 'agent', connectTimeoutSec: 3, root: '/srv/app' },
  },
}))

// read-only ──────────────────────────────────────────────────────────────────
{
  const tools = mount('read-only')
  await assertDenied(tools.ssh_exec.execute({ command: 'true' }, agentExec), /ssh_exec is not allowed/)
  await assertDenied(tools.ssh_write.execute({ path: '/srv/app/a.txt', content: 'x' }, agentExec), /ssh_write/)
  await assertDenied(tools.ssh_upload.execute({ localPath: '/etc/hostname', remotePath: '/srv/app/a.txt' }, agentExec), /ssh_upload/)
  await assertDenied(tools.ssh_download.execute({ remotePath: '/srv/app/a.txt', localPath: '/tmp/out.txt' }, agentExec), /ssh_download/)
  console.log('✔ read-only refuses exec and every write, on the remote and on the local side')

  // Reads stay available, and the status tool reports the mode.
  const status = await tools.ssh_status.execute({ probe: false }, agentExec)
  assert.equal(status.sandboxMode, 'read-only')
  assert.equal(status.sandboxSource, 'session')
  assert.equal(status.servers[0].root, '/srv/app')
  const rendered = tools.ssh_status.output.render(undefined, status)[0].text
  assert.match(rendered, /sandbox: read-only \(session\)/)
  assert.match(rendered, /writable root: \/srv\/app/)
  console.log('✔ ssh_status reports the effective mode and each server\'s writable root')
}

// workspace-write ────────────────────────────────────────────────────────────
{
  const tools = mount('workspace-write')
  await assertDenied(
    tools.ssh_write.execute({ path: '/etc/passwd', content: 'x' }, agentExec),
    /outside the allowed root \/srv\/app/,
  )
  await assertDenied(
    tools.ssh_write.execute({ path: '/srv/app/../etc/passwd', content: 'x' }, agentExec),
    /outside the allowed root/,
  )
  await assertDenied(
    tools.ssh_download.execute({ remotePath: '/srv/app/a.txt', localPath: '/etc/cron.d/evil' }, agentExec),
    /outside the Session's workspace root/,
  )
  // Inside the root the call proceeds to the transport and fails there.
  await assertPassedFence(tools.ssh_write.execute({ path: '/srv/app/a.txt', content: 'x' }, agentExec))
  await assertPassedFence(tools.ssh_exec.execute({ command: 'true' }, agentExec))
  console.log('✔ workspace-write confines writes to the server root and the Session workspace')
}

// off ─────────────────────────────────────────────────────────────────────────
{
  const tools = mount('read-only')
  // The row's own setting overrides the Session's mode.
  const registered = []
  const policy = { resolve: () => ({ mode: 'read-only', workspaceRoot: '/tmp/dsh-ssh-fence-root' }) }
  const offCtx = {
    tools: { register(definition) { registered.push(definition); return () => {} } },
    effect(callback) { const disposer = callback(); return () => disposer?.() },
    inject(names, callback) { if (names.includes('sandboxPolicy')) callback({ sandboxPolicy: policy }) },
    get() { return undefined },
  }
  plugin.apply(offCtx, { dataDir, sandbox: 'off' })
  const offTools = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
  await assertPassedFence(offTools.ssh_exec.execute({ command: 'true' }, agentExec))
  await assertPassedFence(offTools.ssh_write.execute({ path: '/etc/passwd', content: 'x' }, agentExec))
  console.log('✔ the row\'s "sandbox: off" setting lifts the fence entirely')
}

// ── configuration validation ────────────────────────────────────────────────

writeFileSync(configFile, JSON.stringify({
  servers: { relative: { host: '127.0.0.1', port: 2, user: 'nobody', auth: 'agent', root: 'srv/app' } },
}))
{
  const tools = mount('workspace-write')
  // The status tool surfaces the bad root instead of echoing it back.
  const status = await tools.ssh_status.execute({ probe: false }, agentExec)
  assert.equal(status.servers[0].root, '')
  assert.match(status.servers[0].error, /"root" must be an absolute remote path/)
  // And a tool that resolves the target refuses to run against it.
  await assert.rejects(() => tools.ssh_exec.execute({ command: 'true', server: 'relative' }, agentExec), /"root" must be an absolute remote path/)
  console.log('✔ a relative "root" is rejected instead of being silently widened')
}

rmSync(dataDir, { recursive: true, force: true })
console.log('\nall sandbox fence checks passed')
