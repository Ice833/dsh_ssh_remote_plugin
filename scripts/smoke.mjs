/**
 * Offline smoke test for dsh-ssh-remote: validates every tool definition with
 * the harness's own JSON-Schema enforcers, mounts the plugin on a fake context,
 * and exercises the real OpenSSH path against an unreachable address.
 *
 *   node scripts/smoke.mjs      (or: npm run smoke)
 *
 * The schema enforcers are taken from the running installation: the profile's
 * node_modules chain (`$DSH_HOME/profiles/web`) resolves `@deepseek-ai/dsh-tools`,
 * so the test uses the same validator build the host uses. No network access and
 * no configured server are required.
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')

/** Resolve `@deepseek-ai/dsh-tools` from the profile anchor, then any given hint. */
function resolveDshTools() {
  const anchors = [
    join(home, 'profiles', 'web', 'package.json'),
    join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'),
  ]
  if (process.env.DSH_TOOLS_PATH) anchors.unshift(process.env.DSH_TOOLS_PATH)
  for (const anchor of anchors) {
    try {
      return pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-tools')).href
    } catch {
      /* try the next anchor */
    }
  }
  console.error('smoke: cannot resolve @deepseek-ai/dsh-tools; set DSH_TOOLS_PATH to its lib/index.js')
  process.exit(1)
}

const { assertObjectJsonSchema, assertSupportedJsonSchema, validateJsonSchemaValue } = await import(resolveDshTools())

const plugin = await import('../lib/index.js')

assert.equal(plugin.name, 'ssh-remote')
assert.deepEqual(plugin.inject, ['tools'])
assert.equal(typeof plugin.apply, 'function')

const registered = []
const disposed = []
const fakeCtx = {
  tools: {
    register(definition) {
      registered.push(definition)
      return () => disposed.push(definition.name)
    },
  },
  effect(callback) {
    const disposer = callback()
    return () => disposer?.()
  },
  // This suite runs headless: no Connection service ever arrives, so the panel
  // routes must simply stay pending without affecting the tools.
  inject() {},
}

const dataDir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-ssh-smoke-'))
const configFile = join(dataDir, 'servers.json')
plugin.apply(fakeCtx, { dataDir })

const expected = ['ssh_exec', 'ssh_ls', 'ssh_read', 'ssh_write', 'ssh_upload', 'ssh_download', 'ssh_status']
assert.deepEqual(registered.map((tool) => tool.name), expected, 'registered tool names')
console.log(`✔ registered ${registered.length} tools: ${expected.join(', ')}`)

for (const tool of registered) {
  assert.equal(typeof tool.description, 'string')
  assert.ok(tool.description.length > 20, `${tool.name} has a real description`)
  assertObjectJsonSchema(tool.parameters)
  assertSupportedJsonSchema(tool.output.schema)
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')
}
console.log('✔ every parameters/output schema is inside the enforced JSON-Schema subset')

const check = (tool, value) => {
  const violations = validateJsonSchemaValue(tool.output.schema, value)
  assert.deepEqual(violations, [], `${tool.name} output violations: ${violations.join('; ')}`)
  const content = tool.output.render(undefined, value)
  assert.ok(Array.isArray(content) && content[0]?.type === 'text' && typeof content[0].text === 'string')
  return content[0].text
}

const status = registered.find((tool) => tool.name === 'ssh_status')
const exec = registered.find((tool) => tool.name === 'ssh_exec')

// ── no configuration yet ────────────────────────────────────────────────────
const empty = await status.execute({}, {})
check(status, empty)
assert.equal(empty.servers.length, 0)
assert.equal(empty.configFile, configFile)
console.log('✔ ssh_status with no servers file reports an empty configuration')
await assert.rejects(() => exec.execute({ command: 'true' }, {}), /no SSH server configured/)
console.log('✔ ssh_exec without a configured server fails with an actionable message')

// ── malformed file ─────────────────────────────────────────────────────────
writeFileSync(configFile, '{ not json')
const broken = await status.execute({}, {})
check(status, broken)
assert.match(broken.configError, /servers\.json/)
await assert.rejects(() => exec.execute({ command: 'true' }, {}), /cannot read the SSH server file/)
console.log('✔ malformed servers.json surfaces as a config error')

// ── unreachable server: real ssh process, real failure path ────────────────
writeFileSync(configFile, JSON.stringify({
  default: 'bogus',
  servers: { bogus: { host: '127.0.0.1', port: 2, user: 'nobody', auth: 'agent', connectTimeoutSec: 3 } },
}))
const probe = await status.execute({}, {})
const probeText = check(status, probe)
assert.equal(probe.servers[0].ok, false)
assert.ok(probe.servers[0].error.length > 0, 'probe records an error')
console.log(`✔ ssh_status probe of an unreachable server reports: ${probe.servers[0].error}`)
await assert.rejects(() => exec.execute({ command: 'true' }, {}), (error) => {
  assert.match(error.message, /failed for nobody@127\.0\.0\.1:2/)
  return true
})
console.log('✔ ssh_exec raises a transport error instead of pretending the command ran')

// ── unknown / disabled auth paths ──────────────────────────────────────────
writeFileSync(configFile, JSON.stringify({ servers: { nokey: { host: 'example.org', user: 'root', auth: 'keyfile', identityFile: '/nonexistent/key' } } }))
await assert.rejects(() => exec.execute({ command: 'true', server: 'nokey' }, {}), /does not exist/)
writeFileSync(configFile, JSON.stringify({ servers: { nopw: { host: 'example.org', user: 'root', auth: 'password' } } }))
await assert.rejects(() => exec.execute({ command: 'true', server: 'nopw' }, {}), /needs "password"/)
await assert.rejects(() => exec.execute({ command: 'true', server: 'ghost' }, {}), /unknown server "ghost"/)
console.log('✔ keyfile, password and unknown-server validation all fail closed')

// `render` of a status value mentions the file to edit
assert.ok(probeText.includes(configFile))

rmSync(dataDir, { recursive: true, force: true })
console.log('\nall smoke checks passed')
