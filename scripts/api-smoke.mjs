/**
 * Live check of the panel's host API without restarting the harness.
 *
 * Mounts the plugin on a fake context that captures the `connection.fetch`
 * routes, then calls each handler exactly as the browser would — same
 * `{ok, value}` envelope, real SSH through the configured servers.
 *
 *   node scripts/api-smoke.mjs [path]
 */

import { strict as assert } from 'node:assert'

const plugin = await import('../lib/index.js')

const tools = []
const routes = []
let injected = 0
const fakeCtx = {
  tools: { register: (definition) => (tools.push(definition.name), () => {}) },
  effect: (callback) => {
    const disposer = callback()
    return () => disposer?.()
  },
  get: () => undefined,
  // The row waits for Connection via ctx.inject; simulate the service arriving.
  inject(deps, callback) {
    assert.deepEqual(deps, ['connection'])
    injected += 1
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

plugin.apply(fakeCtx, {})

const paths = routes.map((route) => `${route.methods.join('+')} ${route.path}`)
assert.deepEqual(paths, [
  'POST /api/dsh-ssh-remote/servers',
  'POST /api/dsh-ssh-remote/ls',
  'POST /api/dsh-ssh-remote/read',
])
assert.ok(routes.every((route) => route.requestBody === 'buffered'), 'all routes buffer their body')
assert.equal(injected, 1, 'the panel API waits for Connection through ctx.inject')
console.log(`✔ plugin mounted: ${tools.length} tools + ${routes.length} authenticated routes (via ctx.inject)`)

/** Call one route the way the browser does. */
async function call(route, payload) {
  const entry = routes.find((item) => item.path === `/api/dsh-ssh-remote/${route}`)
  assert.ok(entry, `route ${route} registered`)
  const response = await entry.fetch(new Request('http://127.0.0.1/api/dsh-ssh-remote/' + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }))
  assert.equal(response.status, 200, 'envelope always travels as HTTP 200')
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  return response.json()
}

const servers = await call('servers')
assert.equal(servers.ok, true, JSON.stringify(servers))
assert.ok(servers.value.servers.every((entry) => !('password' in entry) && !('passphrase' in entry)), 'no credentials exposed')
console.log(`✔ servers: ${servers.value.servers.map((s) => `${s.id}=${s.user}@${s.host}:${s.port}(${s.auth})`).join(', ') || '(none)'}`)

const path = process.argv[2] ?? '/home/lxy'
const listed = await call('ls', { path })
assert.equal(listed.ok, true, JSON.stringify(listed))
const names = listed.value.entries.map((entry) => entry.name)
console.log(`✔ ls ${path}: ${listed.value.entries.length} entries (${names.slice(0, 6).join(', ')}…)`)

const file = listed.value.entries.find((entry) => entry.type === 'file' && entry.size > 0)
if (file) {
  const target = `${path.replace(/\/$/, '')}/${file.name}`
  const read = await call('read', { path: target, maxBytes: 1024 })
  assert.equal(read.ok, true, JSON.stringify(read))
  console.log(`✔ read ${target}: ${read.value.bytes} bytes, ${read.value.content.length} chars${read.value.truncated ? ' (truncated)' : ''}`)
}

const missing = await call('ls', { path: '/definitely/not/here' })
assert.equal(missing.ok, false)
assert.match(missing.error, /not\/here|No such file/)
console.log(`✔ failure travels as {ok:false, error}: ${missing.error.split('\n')[0]}`)

const unknown = await call('ls', { server: 'ghost' })
assert.equal(unknown.ok, false)
assert.match(unknown.error, /unknown server/)
console.log(`✔ unknown server: ${unknown.error}`)

console.log('\npanel API checks passed')
