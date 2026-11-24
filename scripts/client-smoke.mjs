/**
 * Offline check of the browser half without a browser: loads the module in a
 * simulated `__ModuleLoader__`, inspects the plugin it returns, mounts it on a
 * fake Client context, and renders the panel tree through a tiny React stub.
 *
 *   node scripts/client-smoke.mjs
 */

import { strict as assert } from 'node:assert'

let captured
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.fetch = async () => {
  throw new Error('fetch is not expected during this offline check')
}
// Minimal storage surface: the panel reads/writes one key per Session.
const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
}

await import('../lib/client.js')

assert.ok(captured, 'client module registered itself')
assert.equal(captured.id, 'dsh-ssh-remote', 'module id equals the package name')
assert.equal(typeof captured.factory, 'function')

// ── a minimal React surface: enough for this component tree ─────────────────
function createElement(type, props, ...children) {
  const flat = children.length <= 1 ? children[0] : children
  return { type, props: { ...(props ?? {}), children: flat } }
}
const effects = []
const React = {
  createElement,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useEffect: (fn) => { effects.push(fn) },
  useMemo: (fn) => fn(),
}

/** Render an element tree to a compact string (functions are invoked). */
function render(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(render).join('')
  const { type, props } = node
  if (typeof type === 'function') return render(type(props))
  const label = typeof type === 'string' ? type : String(type)
  return `<${label}>${render(props.children)}</${label}>`
}

const requireStub = (id) => {
  if (id === 'react') return React
  throw new Error(`unexpected module request: ${id}`)
}

const plugin = captured.factory(requireStub)
assert.deepEqual(plugin.inject, ['slots', 'sidebarRight', 'sidebarRightTabs'])
assert.equal(typeof plugin.apply, 'function')

// ── mount on a fake Client context ─────────────────────────────────────────
const registrations = []
const tabs = []
const opened = []
const slots = new Map()
const fakeCtx = {
  sidebarRightTabs: {
    register(definition) {
      tabs.push(definition)
      return () => {}
    },
  },
  sidebarRight: {
    openTab(kind, options) {
      opened.push({ kind, options })
    },
  },
  slots: {
    inject(name, callback) {
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      slots.set(`${options.name}:${options.key ?? options.id}`, component)
      return () => {}
    },
  },
  effect(callback) {
    const disposer = callback()
    return () => disposer()
  },
}

plugin.apply(fakeCtx)

// The tab type: one right-sidebar tab kind per Session surface.
assert.equal(tabs.length, 1)
assert.equal(tabs[0].id, 'dsh-ssh-remote')
assert.equal(tabs[0].kind, 'ssh-remote')
assert.equal(tabs[0].keepMounted, true)
assert.equal(tabs[0].title(), 'SSH 远程文件')
console.log('✔ right-sidebar tab type registered (keepMounted, zh title)')

// Exactly three registrations: panel body, header entry, nothing else.
assert.equal(registrations.length, 2, 'panel body + header entry only')
const body = slots.get('sidebar.right.pane.tab:dsh-ssh-remote')
const header = slots.get('conversation.session.header.utilities:ssh-remote')
assert.ok(body, 'panel body registered under the tab id')
assert.ok(header, 'session-header utility registered')
assert.equal(slots.has('sidebar.panellist:ssh-remote'), false, 'no sidebar panel-list row (that would take over the main column)')
assert.equal(slots.has('main:ssh-remote'), false, 'no main-column panel')
console.log('✔ panel body + header entry registered; no main-column takeover')

// The body receives its Session id through the slot `inject` face.
const bodyOptions = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab').options
assert.equal(typeof bodyOptions.inject, 'function')
assert.deepEqual(bodyOptions.inject('session-abc'), { sessionId: 'session-abc' })
console.log('✔ body inject face carries the Session id (per-Session server memory)')

// ── the panel body ─────────────────────────────────────────────────────────
const info = { tab: { navigation: { params: undefined } } }
const shell = render(body({ sessionId: 'session-abc', useTabInfo: () => info }))
assert.match(shell, /SSH 远程文件/, 'panel title row')
assert.match(shell, /读取中…/, 'panel starts in its loading state')
assert.match(shell, /↑/, 'up control rendered')
assert.match(shell, /⟳/, 'refresh control rendered')
assert.match(shell, /新建文件夹/, 'toolbar exposes “new folder”')
assert.match(shell, /上传/, 'toolbar exposes “upload”')
assert.match(shell, /^.*＋.*$/, 'header exposes the add-server control')
console.log('✔ panel body renders: title row, header controls, toolbar and loading note')

// ── data flow: Workspace-scoped server memory ───────────────────────────────
const calls = []
globalThis.fetch = async (url, init) => {
  const href = String(url)
  calls.push({ href, body: init && typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
  if (href.endsWith('/servers')) {
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        ok: true,
        value: {
          servers: [{ id: 'lxy', host: '192.168.6.32', port: 22, user: 'lxy', auth: 'keyfile' }, { id: 'prod', host: '10.0.0.5', port: 22, user: 'root', auth: 'agent' }],
          default: 'prod',
          configFile: '/tmp/servers.json',
          configError: '',
        },
      }),
    }
  }
  if (href.endsWith('/ls')) {
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ ok: true, value: { server: 'lxy', host: 'lxy@192.168.6.32:22', path: '/home/lxy', entries: [] } }),
    }
  }
  throw new Error(`unexpected request ${href}`)
}

const sessions = { byId: { 'session-abc': { sessionId: 'session-abc', cwd: '/work/alpha' } }, ids: ['session-abc'] }
const workspaces = {
  items: [
    { workspaceId: 'ws-alpha', path: '/work/alpha', sessionIds: ['session-abc'] },
    { workspaceId: 'ws-beta', path: '/work/beta', sessionIds: ['session-other'] },
  ],
}
const props = { sessionId: 'session-abc', useWorkspaces: () => workspaces, useSessions: () => sessions }

/** Render once, run the collected effects, and let the promises settle. */
async function mountPanel(panelProps) {
  effects.length = 0 // discard effects queued by earlier renders
  render(body(panelProps))
  for (const effect of effects.splice(0)) effect()
  for (let tick = 0; tick < 8; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

// (a) A remembered Workspace choice is honoured over servers.json's default.
store.set('dsh-ssh-remote.v1.workspace:ws-alpha', 'lxy')
await mountPanel(props)
let listed = calls.find((call) => call.href.endsWith('/ls'))
assert.ok(listed, 'the panel asked the host for a directory listing')
assert.equal(listed.body.server, 'lxy', 'the Workspace’s remembered server wins over the default')
console.log('✔ remembered Workspace server is reused for the next Session in that Workspace')

// (b) With no memory the default is taken and stored under the Workspace scope.
store.clear()
calls.length = 0
await mountPanel(props)
assert.equal(calls.find((call) => call.href.endsWith('/ls')).body.server, 'prod', 'falls back to servers.json default')
assert.equal(
  store.get('dsh-ssh-remote.v1.workspace:ws-alpha'),
  'prod',
  'the resolved server is stored under the Workspace scope, not the Session',
)
assert.equal(store.has('dsh-ssh-remote.v1.session:session-abc'), false, 'no per-Session key when a Workspace is known')
console.log('✔ first open stores the default at dsh-ssh-remote.v1.workspace:ws-alpha')

// ── the header button opens this Session's panel ───────────────────────────
const button = header({ sessionId: 'session-abc' })
assert.equal(typeof button.props.onClick, 'function')
assert.equal((render(button).match(/<path>/g) ?? []).length, 3, 'header button shows the folder + prompt glyph')
button.props.onClick()
assert.deepEqual(opened, [{ kind: 'ssh-remote', options: undefined }], 'header button opens the ssh-remote tab')
console.log('✔ header button opens the right-sidebar tab')

// A missing Session surface must not throw.
let tolerated = true
try {
  plugin.apply({
    ...fakeCtx,
    sidebarRight: { openTab() { throw new Error('no session surface is mounted') } },
  })
  slots.get('conversation.session.header.utilities:ssh-remote')({}).props.onClick()
} catch {
  tolerated = false
}
assert.equal(tolerated, true, 'a missing Session surface is swallowed')
console.log('✔ openTab without a Session surface is tolerated')

console.log('\nclient half checks passed')
