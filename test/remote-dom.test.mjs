/**
 * Remote / plain-web behaviour of the panel.
 *
 * Over a remote browser there is no Electron preload, so `dshDesktop.browser`
 * does not exist and a <webview> cannot be attached. The panel must still be
 * useful: the same Host routes list rows, the reader can select and copy the
 * composed quote, and clipboard failure falls back to manual copying instead
 * of throwing. No desktop bridge, no guest lease, no binding writes happen here.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const TOOLS = join(root, '.tools', 'node_modules')
const missing = ['react', 'react-dom', 'jsdom'].filter((name) => !existsSync(join(TOOLS, name)))
const skip = missing.length === 0 ? false : `${missing.join(', ')} not installed locally`
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'real-plain.json'), 'utf8'))

async function boot({ clipboard = 'none', execCommand = undefined, open = undefined, provider = 'deepseek' } = {}) {
  const { JSDOM } = skip === false ? await import('file://' + join(TOOLS, 'jsdom', 'lib', 'api.js').replaceAll('\\', '/')) : {}
  const React = skip === false ? (await import('file://' + join(TOOLS, 'react', 'index.js').replaceAll('\\', '/'))).default : null
  const { createRoot } = skip === false ? await import('file://' + join(TOOLS, 'react-dom', 'client.js').replaceAll('\\', '/')) : {}
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://100.100.100.100:54650/', pretendToBeVisual: true })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  const navigator = Object.create(window.navigator)
  const clipboardWrites = []
  // Simulate a remote HTTP page: the async Clipboard API is absent unless the
  // test asks for it, and document.execCommand may also be refused.
  if (clipboard === 'ok') navigator.clipboard = { writeText: async (text) => { clipboardWrites.push(text) } }
  else if (clipboard === 'deny') navigator.clipboard = { writeText: async () => { throw new Error('NotAllowedError') } }
  Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true })
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Element = window.Element
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  const mm = () => ({ matches: false, addListener: () => {}, removeListener: () => {} })
  globalThis.matchMedia = mm
  window.matchMedia = mm
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  // No desktop bridge at all, like a remote browser page.
  const previousDesktop = globalThis.dshDesktop
  delete globalThis.dshDesktop
  const copied = []
  if (execCommand !== undefined) window.document.execCommand = (name) => { copied.push([...window.document.querySelectorAll('textarea')].map((area) => area.value).find((value) => value.includes('下面是我从')) ?? ''); return execCommand }
  const opened = []
  const openStub = open === undefined ? undefined : (url, target, features) => { opened.push({ url, target, features }); return open === 'null' ? null : { focus: () => {} } }
  window.open = openStub
  globalThis.open = openStub
  const storage = window.localStorage
  storage.clear()
  if (provider !== null) storage.setItem('dsh-context-webchat.provider', provider)
  const calls = []
  const fetchStub = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/bootstrap')) return { ok: true, status: 200, json: async () => ({ ok: true, token: 'test-token' }) }
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) })
    if (u.includes('/binding')) {
      const parsed = new URL(u, 'http://x')
      if ((init.method ?? 'GET') === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) }
      if (parsed.searchParams.has('conversationId')) return { ok: true, status: 200, json: async () => ({ ok: true, dshSessionId: null }) }
      return { ok: true, status: 200, json: async () => ({ ok: true, bindings: { deepseek: 'https://chat.deepseek.com/a/chat/s/old' } }) }
    }
    if (u.includes('/session/unseal')) return { ok: true, status: 200, json: async () => ({ ok: true, storage: [], cookie: '', login: 'unknown' }) }
    return { ok: true, status: 200, json: async () => fixture }
  }
  let registered
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { registered = entry } },
    localStorage: storage,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),
    setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
    matchMedia: mm,
    open: openStub,
  }
  const require = (name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  }
  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  const run = new Function('window', 'navigator', 'document', 'matchMedia', 'fetch', 'localStorage', source)
  run(fakeWindow, navigator, window.document, mm, fetchStub, storage)
  const plugin = registered.factory(require)
  let body
  plugin.apply({
    effect: (fn) => { const d = fn(); return d },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: { inject: (name, fn) => fn(), register: (options, component) => { if (options.key === 'dsh-context-webchat') body = component; return () => {} } },
    sidebarRightTabs: { register: () => () => {} },
  })
  const reactRoot = createRoot(window.document.getElementById('root'))
  const act = React.act
  const render = async ({ visible = true } = {}) => {
    await act(async () => {
      reactRoot.render(React.createElement(body, {
        sessionId: 'session-remote',
        t: (key, values) => {
          const template = key === 'picker.preambleText' ? '下面是我从另一份聊天记录里复制过来的内容，只作背景资料。' : key
          return values === undefined ? String(template) : String(template).replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])))
        },
        useTabInfo: () => ({ tab: { sessionId: 'session-remote', visible } }),
      }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
  }
  const click = async (node) => {
    await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
  }
  const finish = async () => {
    await act(async () => { reactRoot.unmount() })
    if (previousDesktop === undefined) delete globalThis.dshDesktop
    else globalThis.dshDesktop = previousDesktop
    storage.clear()
  }
  await render()
  return { window, document: window.document, act, click, render, finish, calls, copied, clipboardWrites, opened, storage }
}

test('remote page renders the picker with rows, a remote-mode indicator and copy/open actions', { skip }, async () => {
  const h = await boot()
  try {
    assert.ok(h.document.querySelector('.dswc-picker') !== null, 'picker is not the rendered view')
    assert.ok(h.document.querySelectorAll('.dswc-row').length > 0, 'rows were not listed without a desktop bridge')
    assert.equal(h.document.querySelector('.dswc-status')?.getAttribute('data-state'), 'remote')
    assert.ok(h.document.querySelector('.dswc-remoteBanner') !== null, 'remote mode is not explained')
    const labels = [...h.document.querySelectorAll('.dswc-actions button')].map((b) => b.textContent.trim())
    assert.ok(labels.includes('action.copyQuote'), 'copy quote action missing: ' + JSON.stringify(labels))
    assert.ok(labels.includes('remote.open'), 'open site action missing')
    assert.equal(labels.includes('action.fillOnly'), false, 'desktop-only fill button must not be offered remotely')
    assert.equal(labels.includes('action.fill'), false, 'desktop-only send button must not be offered remotely')
    // No desktop guest lease, navigation, or binding write was attempted.
    assert.equal(h.calls.some((c) => c.method === 'POST' && c.url.endsWith('/binding')), false)
    assert.equal(h.calls.some((c) => c.url.includes('/session/seal') || c.url.includes('/session/save')), false, 'remote mode must not save guest browser state')
    // Toolbar hides Reload/Unbind which need a live embedded guest.
    const toolbarLabels = [...h.document.querySelectorAll('.dswc-toolbar button')].map((b) => b.textContent.trim())
    assert.equal(toolbarLabels.includes('action.reload'), false)
    assert.equal(toolbarLabels.includes('action.rebind'), false)
  } finally { await h.finish() }
})

test('remote picker composes selected rows and copies them with the Clipboard API when available', { skip }, async () => {
  const h = await boot({ clipboard: 'ok' })
  try {
    const row = [...h.document.querySelectorAll('.dswc-row')].find((node) => (node.getAttribute('data-role') === 'user' || node.getAttribute('data-kind') === 'user') && node.getAttribute('aria-checked') === 'false') ?? h.document.querySelector('.dswc-row')
    assert.ok(row !== null)
    await h.click(row)
    const copy = [...h.document.querySelectorAll('.dswc-actions button')].find((node) => node.textContent.trim() === 'action.copyQuote')
    assert.ok(copy !== undefined && copy.disabled === false, 'copy quote button unavailable')
    await h.click(copy)
    const toastText = h.document.querySelector('.dswc-toast')?.textContent ?? ''
    assert.match(toastText, /toast\.copiedRemote/, 'copy did not report success: ' + toastText)
    assert.ok(h.clipboardWrites.length >= 1, 'clipboard API was not used')
    assert.match(h.clipboardWrites[0], /下面是我从/); assert.ok(h.clipboardWrites[0].includes('> '), 'no blockquote in copied text')
  } finally { await h.finish() }
})

test('remote copy falls back to execCommand and reports manual copying when both are refused', { skip }, async () => {
  const h = await boot({ clipboard: 'deny', execCommand: false })
  try {
    const row = [...h.document.querySelectorAll('.dswc-row')].find((node) => (node.getAttribute('data-role') === 'user' || node.getAttribute('data-kind') === 'user') && node.getAttribute('aria-checked') === 'false') ?? h.document.querySelector('.dswc-row')
    await h.click(row)
    const copy = [...h.document.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.copyQuote')
    await h.click(copy)
    assert.match(h.document.querySelector('.dswc-toast')?.textContent ?? '', /toast\.copyFailed/)
  } finally { await h.finish() }
})

test('remote copy fallback actually invokes the classic copy command', { skip }, async () => {
  const h = await boot({ clipboard: 'none', execCommand: true })
  try {
    const row = [...h.document.querySelectorAll('.dswc-row')].find((node) => (node.getAttribute('data-role') === 'user' || node.getAttribute('data-kind') === 'user') && node.getAttribute('aria-checked') === 'false') ?? h.document.querySelector('.dswc-row')
    await h.click(row)
    const copy = [...h.document.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.copyQuote')
    await h.click(copy)
    assert.equal(h.copied.length, 1, 'execCommand fallback was not invoked')
    assert.ok(h.copied[0].includes('> '), 'no blockquote in fallback copied text')
    assert.match(h.document.querySelector('.dswc-toast')?.textContent ?? '', /toast\.copiedRemote/)
  } finally { await h.finish() }
})

test('opening the site targets the provider URL in a new tab and explains the next step', { skip }, async () => {
  const h = await boot({ open: 'ok' })
  try {
    const openButton = [...h.document.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'remote.open')
    await h.click(openButton)
    assert.equal(h.opened.length, 1)
    assert.equal(h.opened[0].url, 'https://chat.deepseek.com/')
    assert.equal(h.opened[0].target, '_blank')
    assert.match(h.document.querySelector('.dswc-toast')?.textContent ?? '', /remote\.opened/)
  } finally { await h.finish() }
})

test('a blocked popup is reported with the URL so it can be opened manually', { skip }, async () => {
  const h = await boot({ open: 'null' })
  try {
    const openButton = [...h.document.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'remote.open')
    await h.click(openButton)
    const toast = h.document.querySelector('.dswc-toast')?.textContent ?? ''
    assert.match(toast, /remote\.openBlocked/)
  } finally { await h.finish() }
})

test('changing site in remote mode keeps the picker open and does not start a desktop guest', { skip }, async () => {
  const h = await boot()
  try {
    const providerButton = [...h.document.querySelectorAll('.dswc-toolbar button')].find((b) => b.classList.contains('dswc-providerButton'))
    await h.click(providerButton)
    const pick = [...h.document.querySelectorAll('.dswc-providerPick')].find((b) => b.textContent.includes('智谱清言'))
    assert.ok(pick !== undefined)
    await h.click(pick)
    assert.ok(h.document.querySelector('.dswc-picker') !== null)
    assert.equal(h.storage.getItem('dsh-context-webchat.provider'), 'glm-cn')
    // Navigating back to the site creates no webview and issues no bridge calls.
    assert.equal(h.calls.some((c) => c.method === 'POST' && (c.url.includes('/session/seal') || c.url.includes('/session/save'))), false)
  } finally { await h.finish() }
})
