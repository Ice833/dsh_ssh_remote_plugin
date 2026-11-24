/**
 * Offline check of the browser half without a browser: loads the module in a
 * simulated `__ModuleLoader__`, inspects the plugin it returns, mounts it on a
 * fake Client context (`slots` only), and renders the panel tree through a tiny
 * React stub.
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
assert.deepEqual(plugin.inject, ['slots'], 'the panel needs the slot registry only')
assert.equal(typeof plugin.apply, 'function')

// ── mount on a fake Client context ─────────────────────────────────────────
const registrations = []
const slots = new Map()
const fakeCtx = {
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

const entry = registrations.find((item) => item.options.name === 'sidebar.panellist')
const panel = registrations.find((item) => item.options.name === 'main')
assert.ok(entry, 'sidebar panel-list row registered')
assert.equal(entry.options.id, 'ssh-remote', 'row id is the panel id')
assert.equal(entry.options.order, 25, 'row sits right below Context Insight (order 20)')
assert.equal(entry.options.label(), 'SSH 远程文件', 'row label (zh)')
assert.ok(panel, 'matching main panel registered')
assert.equal(panel.options.key, 'ssh-remote', 'main panel keyed by the same id')
assert.equal(registrations.length, 2, 'nothing else is registered (no right-sidebar tab, no foot button)')
assert.equal(slots.has('sidebar.right.pane.tab:dsh-ssh-remote'), false)
assert.equal(slots.has('sidebar.footer.action:ssh-remote-open'), false)
console.log('✔ sidebar row (order 25) + main panel registered; right-sidebar tab and foot button gone')

// ── the sidebar glyph ──────────────────────────────────────────────────────
const glyph = render(entry.component({ size: 18, active: false }))
assert.match(glyph, /^<svg>/, 'the row component renders an svg glyph')
assert.equal((glyph.match(/<path>/g) ?? []).length, 3, 'folder outline + two prompt strokes')
console.log('✔ sidebar glyph renders an 18px svg')

// ── the panel body ─────────────────────────────────────────────────────────
const shell = render(panel.component({}))
assert.match(shell, /SSH 远程文件/, 'panel title row')
assert.match(shell, /读取中…/, 'panel starts in its loading state')
assert.match(shell, /↑/, 'up control rendered')
assert.match(shell, /⟳/, 'refresh control rendered')
console.log('✔ panel body renders: title row + header controls + loading note')

// ── rows use the shared UI font stack ──────────────────────────────────────
assert.ok(!/monospace/.test(JSON.stringify({ ...entry.options })), 'no monospace in registrations')
console.log('✔ registrations carry no font overrides')

console.log('\nclient half checks passed')
