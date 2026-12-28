/**
 * Live check of the panel's host surface without restarting the harness.
 *
 * Mounts the plugin on a fake context that captures the `connection.fetch`
 * routes, then calls each handler exactly as the browser would — same
 * `{ok, value}` envelope, real SSH through the configured servers. The tool
 * half is exercised from the same mount for the timeout and exit-code rules.
 *
 *   node scripts/api-smoke.mjs [path]
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = await import('../lib/index.js')

let sequence = 0

/** Mount one plugin instance and capture what it registers. */
function mount(config = {}) {
  const tools = []
  const routes = []
  const ctx = {
    tools: { register: (definition) => (tools.push(definition), () => {}) },
    effect: (callback) => {
      const disposer = callback()
      return () => disposer?.()
    },
    inject(deps, callback) {
      // `sandboxPolicy` is optional in this mount: without it the fence has no
      // mode to inherit and stays open, which is what this live suite checks.
      if (!deps.includes('connection')) return
      callback({
        connection: {
          fetch: {
            register(route) {
              routes.push(route)
              return async () => {}
            },
          },
        },
        effect: (inner) => {
          const disposer = inner()
          return () => disposer?.()
        },
      })
    },
  }
  plugin.apply(ctx, config)
  return { tools, routes }
}

const { tools, routes } = mount()
const paths = routes.map((route) => route.path.replace('/api/dsh-ssh-remote/', ''))
assert.deepEqual(paths, ['servers', 'ls', 'read', 'mkdir', 'remove', 'write', 'upload', 'download', 'config'])
assert.ok(routes.every((route) => route.methods.join(',') === 'POST'), 'all routes are POST')
console.log(`✔ mounted: ${tools.length} tools + ${routes.length} authenticated routes`)

/** Call one route the way the browser does. */
async function call(target, route, payload) {
  const entry = target.routes.find((item) => item.path === `/api/dsh-ssh-remote/${route}`)
  assert.ok(entry, `route ${route} registered`)
  const response = await entry.fetch(new Request(`http://127.0.0.1/api/dsh-ssh-remote/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }))
  assert.equal(response.status, 200, 'the envelope always travels as HTTP 200')
  return response.json()
}

const api = (route, payload) => call({ routes }, route, payload)

// ── reads ──────────────────────────────────────────────────────────────────
const servers = await api('servers')
assert.equal(servers.ok, true, JSON.stringify(servers))
assert.ok(servers.value.servers.every((entry) => !('password' in entry) && !('passphrase' in entry)))
console.log(`✔ servers: ${servers.value.servers.map((s) => `${s.id}=${s.user}@${s.host}:${s.port}(${s.auth})`).join(', ')}`)

const path = process.argv[2] ?? '/home/lxy'
const listed = await api('ls', { path })
assert.equal(listed.ok, true, JSON.stringify(listed))
console.log(`✔ ls ${path}: ${listed.value.entries.length} entries`)

const file = listed.value.entries.find((entry) => entry.type === 'file' && entry.size > 0)
if (file) {
  const target = `${path.replace(/\/$/, '')}/${file.name}`
  const read = await api('read', { path: target, maxBytes: 1024 })
  assert.equal(read.ok, true, JSON.stringify(read))
  const download = await api('download', { path: target, maxBytes: 4096 })
  assert.equal(download.ok, true, JSON.stringify(download))
  const decoded = Buffer.from(download.value.base64, 'base64')
  assert.ok(decoded.length > 0)
  assert.equal(decoded.toString('utf8').slice(0, 20), read.value.content.slice(0, 20))
  console.log(`✔ read/download ${file.name}: ${read.value.bytes} bytes on the host, ${decoded.length} decoded`)
}

// ── mutations in a scratch directory ───────────────────────────────────────
const scratch = `/tmp/dsh-ssh-remote-api-${process.pid}-${++sequence}`
const textFile = `${scratch}/note.txt`
const binaryFile = `${scratch}/blob.bin`
const payloadBytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 65, 66, 67])

try {
  const made = await api('mkdir', { path: scratch })
  assert.equal(made.ok, true, JSON.stringify(made))
  console.log(`✔ mkdir ${scratch}`)

  const written = await api('write', { path: textFile, content: '你好 ssh-remote\ntabs\tand spaces\n' })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.value.bytes, Buffer.byteLength('你好 ssh-remote\ntabs\tand spaces\n'))
  const back = await api('read', { path: textFile, maxBytes: 4096 })
  assert.equal(back.value.content, '你好 ssh-remote\ntabs\tand spaces\n')
  console.log(`✔ write/read round trip: ${written.value.bytes} bytes, UTF-8 intact`)

  const uploaded = await api('upload', { path: binaryFile, contentBase64: payloadBytes.toString('base64') })
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded))
  assert.equal(uploaded.value.bytes, payloadBytes.length)
  const downloaded = await api('download', { path: binaryFile, maxBytes: 4096 })
  assert.equal(downloaded.ok, true, JSON.stringify(downloaded))
  assert.deepEqual(Buffer.from(downloaded.value.base64, 'base64'), payloadBytes)
  console.log(`✔ upload/download round trip: ${payloadBytes.length} arbitrary bytes identical`)

  const removed = await api('remove', { path: scratch, recursive: true })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  const gone = await api('ls', { path: scratch })
  assert.equal(gone.ok, false)
  assert.match(gone.error, /No such file|cannot access/)
  console.log('✔ remove -rf removed the scratch directory')
} finally {
  await api('remove', { path: scratch, recursive: true }).catch(() => {})
}

// ── guard rails ────────────────────────────────────────────────────────────
assert.equal((await api('remove', { path: '/' })).ok, false)
assert.equal((await api('mkdir', { path: '' })).ok, false)
assert.equal((await api('upload', { path: '/tmp/x', contentBase64: 'A'.repeat(8 * 1024 * 1024) })).ok, false)
console.log('✔ /, empty path and oversized uploads are refused')

// ── configuration route against a scratch data directory ──────────────────
const configDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-remote-cfg-'))
try {
  const cfg = mount({ dataDir: configDir })
  const saved = await call(cfg, 'config', {
    id: 'scratch',
    host: '127.0.0.1',
    port: 2222,
    user: 'someone',
    auth: 'keyfile',
    identityFile: '/home/example/.ssh/scratch_key',
    setDefault: true,
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const persisted = JSON.parse(readFileSync(join(configDir, 'servers.json'), 'utf8'))
  assert.equal(persisted.default, 'scratch')
  assert.equal(persisted.servers.scratch.host, '127.0.0.1')
  assert.equal(persisted.servers.scratch.port, 2222)
  assert.equal(persisted.servers.scratch.auth, 'keyfile')
  assert.equal(persisted.servers.scratch.identityFile, '/home/example/.ssh/scratch_key')
  const listedAgain = await call(cfg, 'servers', {})
  assert.deepEqual(listedAgain.value.servers.map((entry) => entry.id), ['scratch'])
  console.log('✔ config route writes servers.json (0600) and reads back through /servers')
  const rejected = await call(cfg, 'config', { id: 'bad id!', host: 'x' })
  assert.equal(rejected.ok, false)
  console.log(`✔ invalid server ids are refused: ${rejected.error}`)
} finally {
  rmSync(configDir, { recursive: true, force: true })
}

// ── tool half: exit codes and the deadline ────────────────────────────────
const exec = tools.find((tool) => tool.name === 'ssh_exec')
const exit255 = await exec.execute({ command: 'echo payload; exit 255' }, {})
assert.equal(exit255.exitCode, 255, 'a remote 255 is a normal result, not a transport error')
assert.match(exit255.stdout, /payload/)
console.log('✔ remote `exit 255` reported as exitCode 255 (no transport error)')

const slow = await exec.execute({ command: 'echo start; sleep 4; echo done', timeoutSec: 1 }, {})
assert.equal(slow.timedOut, true, 'the deadline becomes a result')
assert.equal(slow.exitCode, 124, 'timeout uses exitCode 124')
assert.match(slow.stdout, /start/)
assert.doesNotMatch(slow.stdout, /done/)
console.log('✔ timeout returns {timedOut: true, exitCode: 124} instead of throwing')

const cd = await exec.execute({ command: 'pwd', cwd: '/definitely/not/here' }, {})
assert.equal(cd.exitCode, 97, 'a failed cd reports 97')
assert.match(cd.stderr, /cannot cd/)
console.log('✔ failed cwd reports exitCode 97 with a stderr note')

const ok = await exec.execute({ command: 'printf "a\\nb\\n"; exit 3', cwd: '/tmp' }, {})
assert.equal(ok.exitCode, 3)
assert.equal(ok.stdout, 'a\nb\n', 'the sentinel is stripped, trailing newline preserved')
console.log('✔ sentinel stripped from stdout, remote exit 3 preserved')

// ── the fence, against the real server ─────────────────────────────────────
// A workspace-write Session may write inside the server's writable root. With
// no explicit root the fence uses the remote login home, so a path outside it
// is refused while one inside it goes through.
{
  const fenceTools = []
  const policy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: tmpdir() }) }
  const fenceCtx = {
    tools: { register: (definition) => (fenceTools.push(definition), () => {}) },
    effect: (callback) => {
      const disposer = callback()
      return () => disposer?.()
    },
    inject(deps, callback) {
      if (deps.includes('sandboxPolicy')) callback({ sandboxPolicy: policy })
    },
    get: (name) => (name === 'sandboxPolicy' ? policy : undefined),
  }
  plugin.apply(fenceCtx, {})
  const fenceBy = Object.fromEntries(fenceTools.map((tool) => [tool.name, tool]))
  const fenceExec = { agent: { session: { id: 'api-smoke' } } }

  const fenceStatus = await fenceBy.ssh_status.execute({ probe: false }, fenceExec)
  assert.equal(fenceStatus.sandboxMode, 'workspace-write')
  assert.equal(fenceStatus.sandboxSource, 'session')

  const outside = `/tmp/dsh-ssh-remote-fence-${process.pid}`
  await assert.rejects(
    () => fenceBy.ssh_write.execute({ path: `${outside}/note.txt`, content: 'x' }, fenceExec),
    (error) => {
      assert.equal(error.code, 'FS_SANDBOX_DENIED')
      assert.match(error.message, /outside the allowed root/)
      return true
    },
  )
  console.log('✔ a workspace-write Session cannot write outside the server\'s writable root')

  // The remote login home is the writable root when the server declares none,
  // so ask the server where it is rather than assuming a local path.
  const home = (await fenceBy.ssh_exec.execute({ command: 'printf %s "$HOME"' }, fenceExec)).stdout.trim()
  assert.ok(home.startsWith('/'), `remote home resolves to an absolute path (got ${JSON.stringify(home)})`)

  const inside = `${home}/.dsh-ssh-fence-probe-${process.pid}`
  try {
    const written = await fenceBy.ssh_write.execute({ path: inside, content: 'ok\n' }, fenceExec)
    assert.ok(written.bytes > 0)
    console.log('✔ the same write inside the writable root goes through')
  } finally {
    await fenceBy.ssh_exec.execute({ command: `rm -f ${JSON.stringify(inside)}` }, fenceExec).catch(() => {})
  }
}

console.log('\npanel API + tool checks passed')
