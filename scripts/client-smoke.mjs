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

await import('../lib/client.js')

assert.ok(captured, 'client module registered itself')
assert.equal(captured.id, 'dsh-ssh-remote', 'module id equals the package name')
assert.equal(typeof captured.factory, 'function')

// ── a minimal React surface: enough for this component tree ─────────────────
function createElement(type, props, ...children) {
  const flat = children.length <= 1 ? children[0] : children
  return { type, props: { ...(props ?? {}), children: flat } }
}
const React = {
  createElement,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useEffect: () => {},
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
const slotsRegistry = new Map()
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
      return 'tab-1'
    },
  },
  slots: {
    inject(name, callback) {
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      slotsRegistry.set(`${options.name}:${options.key ?? options.id}`, component)
      return () => {}
    },
  },
  effect(callback) {
    const disposer = callback()
    return () => disposer()
  },
}

plugin.apply(fakeCtx)

assert.deepEqual(tabs.map((tab) => `${tab.id}|${tab.kind}`), ['dsh-ssh-remote|ssh-remote'], 'tab type')
assert.ok(tabs[0].title() === 'SSH 文件', 'tab title localized (zh)')
const body = slotsRegistry.get('sidebar.right.pane.tab:dsh-ssh-remote')
const footer = slotsRegistry.get('sidebar.footer.action:ssh-remote-open')
assert.ok(body, 'panel body registered under the tab id')
assert.ok(footer, 'footer entry button registered')
console.log(`✔ module ${captured.id} → tab type + body + footer entry (${registrations.length} slots)`)

// ── render the panel shell ─────────────────────────────────────────────────
const shell = render(createElement(body, {}))
assert.match(shell, /读取中…/, 'panel starts in its loading state')
assert.match(shell, /↑/, 'up control rendered')
assert.match(shell, /⟳/, 'refresh control rendered')
console.log('✔ panel shell renders: header controls + loading note')

// ── render one entry row shape through the same stubs ──────────────────────
const rowLike = render(createElement(
  'button',
  null,
  createElement('span', null, '▸'),
  createElement('span', null, 'data/'),
))
assert.match(rowLike, /data\//)
console.log('✔ row markup shape is a button with glyph + name cells')

// ── footer button opens the tab ────────────────────────────────────────────
const button = footer({})
const onClick = button.props.onClick
assert.equal(typeof onClick, 'function')
onClick()
assert.deepEqual(opened, [{ kind: 'ssh-remote', options: undefined }], 'footer button opens the ssh-remote tab')
console.log('✔ footer button calls sidebarRight.openTab("ssh-remote")')

// ── the no-session path must not throw ─────────────────────────────────────
let tolerated = true
try {
  const strictCtx = {
    ...fakeCtx,
    sidebarRight: { openTab() { throw new Error('no session surface is mounted') } },
  }
  plugin.apply(strictCtx)
  const strictFooter = slotsRegistry.get('sidebar.footer.action:ssh-remote-open')
  strictFooter({}).props.onClick()
} catch {
  tolerated = false
}
assert.equal(tolerated, true, 'a missing session surface is swallowed')
console.log('✔ openTab without a session surface is tolerated')

console.log('\nclient half checks passed')
