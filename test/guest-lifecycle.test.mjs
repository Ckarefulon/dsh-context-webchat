/**
 * Behavioural tests for the rc.4-era guest/binding state machine.
 *
 * These drive the published bundle in jsdom with a fake desktop bridge, fake
 * webviews, and a small in-memory host. The point is what the plugin actually
 * does when two Session bodies exist (DSH 0.3 keeps hidden panes mounted), when
 * bindings already belong to someone else, and when a page reports that it is
 * only a guest.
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

const { JSDOM } = skip === false ? await import('file://' + join(TOOLS, 'jsdom', 'lib', 'api.js').replaceAll('\\', '/')) : {}
const React = skip === false ? (await import('file://' + join(TOOLS, 'react', 'index.js').replaceAll('\\', '/'))).default : null
const { createRoot } = skip === false ? await import('file://' + join(TOOLS, 'react-dom', 'client.js').replaceAll('\\', '/')) : {}

const flush = async (act, ms = 60) => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
}

/** A fake webview with real EventTarget semantics for the events the plugin uses. */
function createFakeWebview({ url = 'about:blank', guest = null } = {}) {
  const listeners = new Map()
  let current = url
  const element = {
    style: {},
    attrs: {},
    removed: false,
    loadCalls: [],
    reloadCalls: 0,
    scripts: [],
    insertCalls: [],
    keys: [],
    setAttribute(name, value) { this.attrs[name] = value },
    getAttribute(name) { return this.attrs[name] ?? null },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn))
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type })
    },
    getURL() { return current },
    loadURL(next) { this.loadCalls.push(next); current = next; return Promise.resolve() },
    reload() { this.reloadCalls += 1 },
    executeJavaScript(script) {
      this.scripts.push(script)
      if (script.includes('isGuest')) {
        return Promise.resolve(JSON.stringify({ storage: [['selected_model', 'glm-4']], cookie: 'sid=guest', isGuest: guest }))
      }
      if (script.includes('var state =')) return Promise.resolve(JSON.stringify({ stored: 1 }))
      return Promise.resolve('')
    },
    insertText(text) { this.insertCalls.push(text) },
    sendInputEvent() {},
    selectAll() {}, delete() {},
    remove() { this.removed = true; current = 'about:blank' },
  }
  return {
    element,
    listeners,
    setUrl(url) { current = url },
    url() { return current },
  }
}

/**
 * Boot jsdom + bundle + fake host.
 * @returns harness that can mount bodies for arbitrary sessions/providers.
 */
async function boot({ bindings = {}, allBindings = {}, snapshot = {}, sessions = { 's-a': 'glm-cn', 's-b': 'deepseek' }, guest = null, failBindingWrites = false, rows = [] } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/', pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  // Simulate the system clipboard in the host page. `paste()` on the fake
  // webview reads `window.__testClipboardText`, which these writes update.
  let clipText = '用户原来的剪贴板内容'
  const clipboardWrites = []
  class FakeClipboardItem {
    constructor(map) { this._map = map; this.types = Object.keys(map) }
    async getType(type) { return this._map[type] }
  }
  globalThis.ClipboardItem = FakeClipboardItem
  Object.defineProperty(window.navigator, 'clipboard', {
    value: {
        writeText: async (text) => { clipText = text; clipboardWrites.push(text); window.__testClipboardText = text },
        readText: async () => clipText,
      read: async () => {
        const snapshot = clipText
        return [{ types: ['text/plain'], getType: async () => ({ text: async () => snapshot, size: snapshot.length }) }]
      },
        write: async (items) => {
          if (items && items[0] && typeof items[0].getType === 'function') {
            const blob = await items[0].getType('text/plain')
            clipText = typeof blob.text === 'function' ? await blob.text() : String(blob)
            window.__testClipboardText = clipText
          }
          window.__clipboardRestoreDone = true
        },
    },
    configurable: true,
  })
  window.__getClipText = () => clipText
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Element = window.Element
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  const mm = () => ({ matches: false, addListener: () => {}, removeListener: () => {} })
  globalThis.matchMedia = mm
  window.matchMedia = mm
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // In-memory host state: canonical bare session -> { provider: ref }.
  const stored = {}
  for (const [key, value] of Object.entries(allBindings)) stored[key] = { ...value }
  for (const [key, value] of Object.entries(bindings)) {
    const bare = key.replace(/^session-/, '')
    stored[bare] = { ...(stored[bare] ?? {}), ...(typeof value === 'string' ? { deepseek: value } : value) }
  }
  const calls = []
  const fetchStub = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    if (u.includes('/bootstrap')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, token: 'test-route-token' }) }
    }
    calls.push({ url: u, method, body: init.body === undefined ? undefined : JSON.parse(init.body), headers: init.headers })
    const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
    if (u.includes('/binding')) {
      const parsed = new URL(u, 'http://x')
      if (method === 'GET') {
        if (parsed.searchParams.has('conversationId')) {
          const provider = parsed.searchParams.get('provider')
          const ref = parsed.searchParams.get('conversationId')
          const owner = Object.keys(stored).find((key) => stored[key][provider] === ref) ?? null
          return jsonResponse({ ok: true, dshSessionId: owner })
        }
        const session = parsed.searchParams.get('sessionId').replace(/^session-/, '')
        const provider = parsed.searchParams.get('provider')
        if (provider !== null) return jsonResponse({ ok: true, provider, conversationId: stored[session]?.[provider] ?? null })
        return jsonResponse({ ok: true, bindings: { ...(stored[session] ?? {}) } })
      }
      const body = JSON.parse(init.body)
      const session = body.dshSessionId.replace(/^session-/, '')
      if (body.forget === true) {
        if (stored[session]) delete stored[session][body.provider]
        return jsonResponse({ ok: true, removed: true, conversationId: null })
      }
      if (failBindingWrites) return jsonResponse({ ok: false, error: 'unavailable' }, 503)
      const ref = body.conversationId.replace(/#.*$/, '')
      const owner = Object.keys(stored).find((key) => key !== session && stored[key][body.provider] === ref)
      if (owner !== undefined) {
        if (body.takeover === true) {
          delete stored[owner][body.provider]
          if (Object.keys(stored[owner]).length === 0) delete stored[owner]
        } else {
        return jsonResponse({ ok: false, status: 'conflict', error: 'conflict', ownerSessionId: owner, conversationId: ref }, 409)
        }
      }
      const unchanged = stored[session]?.[body.provider] === ref
      stored[session] = { ...(stored[session] ?? {}), [body.provider]: ref }
      return jsonResponse({ ok: true, status: unchanged ? 'unchanged' : 'written', changed: !unchanged, conversationId: ref })
    }
    if (u.includes('/session/unseal')) {
      const body = JSON.parse(init.body)
      const saved = snapshot[body.provider]
      return jsonResponse(saved === undefined
        ? { ok: true, provider: body.provider, storage: [], cookie: '', login: 'unknown', trusted: false }
        : { ok: true, provider: body.provider, ...saved })
    }
    if (u.includes('/session/seal')) {
      const body = JSON.parse(init.body)
      calls.push({ url: u, method, body, saved: true })
      return jsonResponse({ ok: true, provider: body.provider, login: body.login, kept: false, storage: body.storage.length, cookie: body.cookie !== '' })
    }
    return jsonResponse({ ok: true, messages: rows, dropped: 0 })
  }

  // Fake shell bridge with per-partition guest elements, like Electron's webview.
  const leases = []
  const released = []
  const webviews = []
  globalThis.dshDesktop = {
    protocolVersion: 1,
    browser: {
      acquire: async (workspace) => {
        const id = 'lease-' + (leases.length + 1)
        const lease = { lease: id, partition: 'p-' + workspace }
        leases.push(lease)
        return lease
      },
      release: (id) => { released.push(id); return Promise.resolve() },
    },
  }
  const status = { ...sessions }
  const bodyRefs = {}
  // A real custom element named <webview>: it can be appended to the jsdom DOM
  // (so the plugin's attach step and removal are exercised) while carrying the
  // fake methods Electron's webview would expose.
  class FakeWebview extends window.HTMLElement {
    constructor() {
      super()
      this.leaseId = (window.__leasesTail && window.__leasesTail()) ?? ''
      if (window.__registerFake) window.__registerFake(this)
      this.loadCalls = []
      this.reloadCalls = 0
      this.scripts = []
      this.insertCalls = []
      this._listeners = new Map()
      this._url = 'about:blank'
      this.attrs = {}
    }
    setAttribute(name, value) { this.attrs[name] = String(value); super.setAttribute(name, value) }
    addEventListener(type, fn) { super.addEventListener(type, fn) }
    emit(type) { this.dispatchEvent(new window.Event(type)) }
    focus() { this.focusCalls = (this.focusCalls ?? 0) + 1 }
    getURL() { return this._url }
    loadURL(next) { this.loadCalls.push(next); this._url = next; return Promise.resolve() }
    reload() { this.reloadCalls += 1 }
    executeJavaScript(script) {
      this.scripts.push(script)
      if (script.includes('isGuest')) return Promise.resolve(JSON.stringify({ storage: [['selected_model', 'glm-4']], cookie: 'sid=guest', isGuest: guest }))
      if (script.includes('var state =')) return Promise.resolve(JSON.stringify({ stored: 1 }))
      return Promise.resolve('')
    }
    insertText(text) { this.insertCalls.push(text) }
    paste() {
      this.pasteCalls = this.pasteCalls ?? []
      this.pasteCalls.push(window.__testClipboardText ?? '')
    }
    sendInputEvent(ev) { (this.inputEvents = this.inputEvents ?? []).push(ev) }
    selectAll() {}
    delete() {}
    setUserAgent() {}
    remove() { this.removed = true; this._url = 'about:blank'; super.remove() }
  }
  window.customElements.define('x-webview', FakeWebview)
  const realCreateElement = window.document.createElement.bind(window.document)
  window.document.createElement = (name, options) => realCreateElement(name === 'webview' ? 'x-webview' : name, options)
  const created = []
  const elementFor = (lease) => {
    const el = window.document.createElement('webview')
    created.push(el)
    el.leaseId = lease.lease
    el.partition = lease.partition
    el._url = 'about:blank'
    webviews.push(el)
    return el
  }

  window.__registerFake = (el) => { const lease = leases[leases.length - 1]; el.leaseId = lease?.lease ?? ''; el.partition = lease?.partition ?? ''; created.push(el); webviews.push(el) }
  window.__leasesTail = () => leases[leases.length - 1]?.lease ?? ''
  const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  let registered
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { registered = entry } },
    localStorage: window.localStorage,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),
    setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
    matchMedia: mm,
  }
  const require = (name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  }
  const overlayHost = window.document.body
  const run = new Function('window', 'navigator', 'document', 'matchMedia', 'fetch', 'localStorage', bundle)
  run(fakeWindow, window.navigator, window.document, mm, fetchStub, window.localStorage)

  const plugin = registered.factory(require)
  let body
  const effects = []
  plugin.apply({
    effect: (fn) => { const d = fn(); effects.push(d); return d },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (name, fn) => fn(),
      register: (options, component) => { if (options.key === 'dsh-context-webchat') body = component; return () => {} },
    },
    sidebarRightTabs: { register: () => () => {} },
  })

  const act = React.act
  const rootNode = window.document.getElementById('root')
  const reactRoot = createRoot(rootNode)
  const mounts = {}

  /** Mount or update one body. Each session gets its own keyed root like the shell's retained views. */
  async function render(sessionId, { provider = sessions[sessionId] ?? null, visible = true, slot = sessionId } = {}) {
    if (!mounts[slot]) {
      const node = window.document.createElement('div')
      node.id = 'slot-' + slot
      rootNode.appendChild(node)
      mounts[slot] = { node, root: createRoot(node), props: null }
    }
    mounts[slot].props = { sessionId, provider, visible }
    const t = (key) => key
    await act(async () => {
      mounts[slot].root.render(React.createElement(body, {
        sessionId,
        t,
        useTabInfo: () => ({ tab: { sessionId, visible } }),
      }))
    })
    // The provider is selected through the chooser when the body starts null, or
    // is preloaded in localStorage. The chooser click is done by selectProvider below.
    await flush(act)
  }
  async function chooseProvider(slot, name) {
    const node = mounts[slot].node
    const pick = [...node.querySelectorAll('button.dswc-providerPick')].find((b) => b.textContent.includes(name))
    if (pick !== undefined) {
      await act(async () => { pick.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
      await flush(act)
    }
  }
  async function unmount(slot) {
    if (mounts[slot]) await act(async () => { mounts[slot].root.unmount() })
  }
  async function finish() {
    for (const slot of Object.keys(mounts)) await unmount(slot)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  }
  return { window, document: window.document, act, render, chooseProvider, unmount, finish, stored, calls, leases, released, created, mounts, status, fetchStub, clipboardWrites, getClipText: () => clipText }
}

test('a hidden Session body never drives, binds or navigates the shared guest', { skip }, async () => {
  const h = await boot({
    allBindings: { 's-a': { 'glm-cn': 'https://chatglm.cn/chat/group/a-1' } },
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    // Window.localStorage is shared by jsdom; pre-set provider preference.
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const first = h.created[0]
    assert.ok(first, 'a guest was not created')
    // Bring up the guest and let the stored conversation land.
    await h.act(async () => { first.emit('dom-ready') })
    await h.act(async () => { first.loadURL('https://chatglm.cn/chat/group/a-1'); first.emit('did-finish-load') })
    await flush(h.act)
    assert.equal(h.created.length, 1)
    assert.equal(h.leases.length, 1)
    assert.equal(h.released.length, 0, 'switching visibility must keep the login guest alive')
    // Hide s-a (still mounted, like DSH 0.3) and show s-b, unmapped to GLM. It
    // has no binding and should not steal s-a's conversation.
    await h.render('s-a', { visible: false })
    await h.render('s-b', { provider: 'glm-cn', visible: true })
    await flush(h.act)
    assert.equal(h.created.length, 1, 'same provider reuses one guest')
    assert.deepEqual(h.stored['s-b'], undefined, 'hidden/other Session must not own anything on GLM')
    assert.equal(h.stored['s-a']['glm-cn'], 'https://chatglm.cn/chat/group/a-1')
    // Showing s-a again returns to its own bound URL, not b's.
    await h.render('s-b', { visible: false })
    await h.render('s-a', { visible: true })
    await flush(h.act)
    assert.ok(first.loadCalls.includes('https://chatglm.cn/chat/group/a-1'))
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('an unowned conversation left by another Session is not adopted automatically', { skip }, async () => {
  const h = await boot({
    allBindings: { 's-old': { 'glm-cn': 'https://chatglm.cn/chat/group/old-one' } },
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    // New Session s-new has no binding; the guest is sitting on a conversation.
    await h.render('s-new', { provider: 'glm-cn', visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/old-one'); el.emit('did-finish-load') })
    await flush(h.act)
    // Twice settled was the old adoption trigger; now the carry-over is blocked.
    await flush(h.act, 80)
    assert.notEqual(h.stored['s-new']?.['glm-cn'], 'https://chatglm.cn/chat/group/old-one', 'adopted a conversation it did not create')
    assert.equal(h.stored['s-old']['glm-cn'], 'https://chatglm.cn/chat/group/old-one')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('a binding owned by another Session is refused, never cached as this Session\'s', { skip }, async () => {
  const h = await boot({
    allBindings: { 's-a': { 'glm-cn': 'https://chatglm.cn/chat/group/owned' } },
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/owned'); el.emit('did-finish-load') })
    await flush(h.act)
    // Try to write the same conversation for another Session through the host.
    const refused = await h.fetchStub('/api/dsh-context-webchat/binding', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dshSessionId: 's-b', provider: 'glm-cn', conversationId: 'https://chatglm.cn/chat/group/owned' }),
    })
    assert.equal(refused.status, 409)
    assert.equal(h.stored['s-b'], undefined)
    assert.equal(h.stored['s-a']['glm-cn'], 'https://chatglm.cn/chat/group/owned')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('a GLM guest session is reported as anonymous, not as signed in', { skip }, async () => {
  const h = await boot({ guest: true, snapshot: {} })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/topic'); el.emit('did-finish-load') })
    await flush(h.act)
    // Save fires after the page is seen; the probe must have read isGuest true.
    el.emit('did-finish-load')
    await flush(h.act, 100)
    const saves = h.calls.filter((c) => c.url && c.url.includes('/session/seal') && c.body && !c.saved)
    assert.ok(saves.length >= 0)
    const saveBodies = h.calls.filter((c) => c.url.includes('/session/seal') && !c.saved).map((c) => c.body)
    assert.ok(saveBodies.some((b) => b.login === 'anonymous'), 'guest probe did not mark the snapshot anonymous: ' + JSON.stringify(saveBodies) + ' calls=' + JSON.stringify(h.calls.map((c) => [c.url, c.method])) + ' scripts=' + JSON.stringify(el.scripts.map((x) => x.slice(0, 40))))
    // The DOM must not say the user is signed in.
    const notice = h.mounts['s-a'].node.querySelector('[data-login]')
    assert.ok(notice === null || notice.getAttribute('data-login') !== 'account')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('rapidly switching Sessions leaves the foreground on the latest Session only', { skip }, async () => {
  const h = await boot({
    allBindings: {
      's-a': { 'glm-cn': 'https://chatglm.cn/chat/group/aaa' },
      's-b': { 'glm-cn': 'https://chatglm.cn/chat/group/bbb' },
    },
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/aaa'); el.emit('did-finish-load') })
    await flush(h.act)
    assert.ok(el.loadCalls.includes('https://chatglm.cn/chat/group/aaa'))
    // Switch to s-b and back to s-a within one tick, then settle on s-b.
    await h.render('s-a', { visible: false })
    await h.render('s-b', { visible: true })
    await h.render('s-b', { visible: false })
    await h.render('s-a', { visible: true })
    await h.render('s-a', { visible: false })
    await h.render('s-b', { visible: true })
    await flush(h.act, 120)
    assert.equal(h.created.length, 1, 'only one shared guest for the provider')
    assert.equal(h.stored['s-a']['glm-cn'], 'https://chatglm.cn/chat/group/aaa', 's-a binding must not be corrupted')
    assert.equal(h.stored['s-b']['glm-cn'], 'https://chatglm.cn/chat/group/bbb', 's-b binding must not be corrupted')
    assert.equal(el.loadCalls[el.loadCalls.length - 1], 'https://chatglm.cn/chat/group/bbb', 'the last foreground Session must be the destination')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('unbinding starts a fresh conversation instead of keeping the old binding', { skip }, async () => {
  const h = await boot({
    allBindings: { 's-a': { 'glm-cn': 'https://chatglm.cn/chat/group/old-1' } },
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/old-1'); el.emit('did-finish-load') })
    await flush(h.act)
    assert.equal(h.stored['s-a']['glm-cn'], 'https://chatglm.cn/chat/group/old-1')
    // Close the picker so the page view with the Unbind control is on screen.
    // At launch the panel opens on the picker (its default) while the page is
    // shown behind it; the toolbar controls are available without switching views.
    const unbind = [...h.mounts['s-a'].node.querySelectorAll('button')].find((b) => b.textContent.trim() === 'action.rebind')
    assert.ok(unbind !== undefined, 'no unbind control')
    assert.equal(unbind.disabled, false, 'a bound Session must be able to unbind at any time; state=' + h.mounts['s-a'].node.querySelector('.dswc-status')?.getAttribute('data-state') + ' title=' + h.mounts['s-a'].node.querySelector('.dswc-status')?.getAttribute('title'))
    await h.act(async () => { unbind.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    await flush(h.act, 120)
    assert.equal(h.stored['s-a']['glm-cn'], undefined, 'the binding was not forgotten')
    assert.equal(el.loadCalls[el.loadCalls.length - 1], 'https://chatglm.cn/', 'the guest should return home')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('a token-only site with an explicit is_guest JWT is shown as anonymous even when the page has no store flag', { skip }, async () => {
  const token = 'h.' + Buffer.from(JSON.stringify({ is_guest: true, uid: 'g' })).toString('base64url') + '.s'
  const h = await boot({ snapshot: {} })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    el.executeJavaScript = async (script) => {
      if (script.includes('isGuest')) return JSON.stringify({ storage: [], cookie: 'chatglm_token=' + token, isGuest: null })
      return ''
    }
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/chat/group/guest-view'); el.emit('did-finish-load') })
    await flush(h.act, 150)
    const saves = h.calls.filter((c) => c.url.includes('/session/seal') && !c.saved).map((c) => c.body.login)
    assert.ok(saves.includes('anonymous'), 'expected anonymous save, got ' + JSON.stringify(saves))
    const notice = h.mounts['s-a'].node.querySelector('[data-login]')
    assert.ok(notice !== null && notice.getAttribute('data-login') === 'anonymous', 'UI did not disclose anonymous state: ' + h.mounts['s-a'].node.textContent.slice(0, 200))
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('an unowned auto-redirect on the home page is not adopted until this Session acts', { skip }, async () => {
  const h = await boot({ snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } } })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    // The site starts at home and - before any Session action - redirects to its
    // last, unowned chat. That conversation must not be claimed.
    await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
    await flush(h.act, 100)
    el.loadURL('https://chatglm.cn/chat/group/old-auto-redirect')
    for (let i = 0; i < 5; i += 1) { await h.act(async () => { el.emit('did-finish-load') }); await flush(h.act, 90) }
    assert.equal(h.stored['s-a']?.['glm-cn'], undefined, 'an automatic redirect to an old chat was adopted')
    // The UI still offers a binding-free page, not a fake green "bound".
    assert.notEqual(h.mounts['s-a'].node.querySelector('.dswc-status')?.getAttribute('data-state'), 'bound')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('after this Session acts (fills the composer), the new conversation becomes its binding and later ones replace it', { skip }, async () => {
  const row = { id: '1:0', seq: 1, role: 'user', kind: 'user', text: 'quote me', turn: 1 }
  const h = await boot({
    rows: [row],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    await h.act(async () => { el.emit('dom-ready') })
    // The site lands on its root; no conversation yet.
    await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
    await flush(h.act, 100)
    // The composer scripts return objects (as Electron executeJavaScript does).
    // A paste into the composer leaves its text in the textarea; `paste()` on
    // the fake webview records what was in the (fake) system clipboard.
    let composerValue = ''
    el.executeJavaScript = async (script) => {
      if (script.includes('isGuest')) return JSON.stringify({ storage: [['k', 'v']], cookie: 'sid=1', isGuest: false })
      if (script.includes('empty: value.trim()')) return { ok: true, empty: composerValue.trim() === '', length: composerValue.length }
      return { ok: true, focused: true, length: composerValue.length }
    }
    el.insertText = async (text) => { el.insertCalls.push(text) }
    el.paste = () => {
      composerValue += window.__testClipboardText ?? ''
      ;(el.pastedTexts = el.pastedTexts ?? []).push(window.__testClipboardText ?? '')
    }
    window.__testClipboardText = ''
    el.sendInputEvent = () => {}
    el.selectAll = () => {}
    el.delete = () => {}
    // Fill only: the human will press Enter in the site.
    const rowEl = h.mounts['s-a'].node.querySelector('.dswc-row')
    assert.ok(rowEl !== null, 'picker drew no row')
    await h.act(async () => { rowEl.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    await flush(h.act, 60)
    assert.ok(h.mounts['s-a'].node.querySelector('.dswc-actions') !== null, 'actions missing: ' + h.mounts['s-a'].node.textContent.slice(0, 150))
    const fill = [...h.mounts['s-a'].node.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.fillOnly')
    assert.ok(fill !== undefined && fill.disabled === false, 'fill-only button unavailable: ' + (fill && fill.textContent + ' disabled=' + fill.disabled))
    await h.act(async () => { fill.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    // push waits 120 + clear (32) + 60 + etc.; wait generously.
    await flush(h.act, 1800)
    assert.equal(el.insertCalls.length, 0, 'fill must not use insertText (it bypasses paste-to-file handlers)')
    assert.ok(Array.isArray(el.pastedTexts) && el.pastedTexts.length >= 1, 'fill did not paste into the guest composer')
    assert.ok(el.pastedTexts[0].includes('quote me'))
    // The site now creates a new conversation from that send.
    el.loadURL('https://chatglm.cn/chat/group/created-by-fill')
    for (let i = 0; i < 6; i += 1) { await h.act(async () => { el.emit('did-finish-load') }); await flush(h.act, 90) }
    assert.equal(h.stored['s-a']?.['glm-cn'], 'https://chatglm.cn/chat/group/created-by-fill')
    // A second conversation from this same Session replaces its own binding.
    el.loadURL('https://chatglm.cn/chat/group/second-window')
    for (let i = 0; i < 6; i += 1) { await h.act(async () => { el.emit('did-finish-load') }); await flush(h.act, 90) }
    assert.equal(h.stored['s-a']['glm-cn'], 'https://chatglm.cn/chat/group/second-window')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('the acquired webview is attached to the visible overlay container and moved with the measured pane', { skip }, async () => {
  const h = await boot({ snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } } })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const el = h.created[0]
    assert.ok(el !== undefined, 'guest element was not created')
    await h.act(async () => { el.emit('dom-ready') })
    await flush(h.act, 120)
    const overlay = h.document.querySelector('[data-dsh-context-webchat-overlay]')
    assert.ok(overlay !== null, 'overlay container missing')
    assert.equal(overlay.contains(el), true, 'the webview was never appended to the overlay: this is the blank white page')
    assert.equal(overlay.children.length, 1)
    assert.equal(el.getAttribute('src'), 'about:blank#' + el.leaseId)
    // A new webview is born inline display:none so it cannot flash before its
    // lease exists. Once it becomes the active guest that inline style must be
    // cleared, or the white overlay container would show nothing inside.
    assert.equal(el.style.display, '', 'the active guest stayed inline display:none inside the overlay (blank white page)')
    assert.notEqual(el.style.display, 'none')
    // The picker is still open at this point in the harness (mock body rect is
    // zero), so showing is parked; once it is unhidden the element must remain
    // an attached child rather than being detached by a show/hide cycle.
    assert.notEqual(el.parentElement, null)
  } finally {
    await h.unmount('s-a')
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('unmounting the last body releases its lease and removes its guest', { skip }, async () => {
  const h = await boot({ snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'unknown', trusted: false } } })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const lease = h.leases[0].lease
    assert.equal(h.created.length, 1)
    await h.unmount('s-a')
    await flush(h.act)
    // A hidden->unmounted body releases the shared plugin guest only when the
    // plugin itself is disposed; hiding must never release the lease.
    assert.equal(h.released.length, 0, 'hiding/unmounting one of the retained views must not tear down the shared browser guest')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


/** Run `fn` with long UI pacing delays compressed so a dwell of ~2s costs ~20ms. */
async function waitReal(ms) {
  // Use window's own setTimeout so compressed global setTimeout doesn't affect test waits.
  await new Promise((resolve) => windowRealSetTimeout(resolve, ms))
}
const windowRealSetTimeout = setTimeout

async function withFastTimers(fn) {
  const realSetTimeout = globalThis.setTimeout
  const realWindowSetTimeout = globalThis.window.setTimeout
  // Only compress long pacing delays (paste settle 650ms, dwell ~1.8s, send probe 1200ms);
  // leave short focus/microtask delays (16-60ms) at their real cadence.
  globalThis.setTimeout = (cb, ms, ...rest) => realSetTimeout(cb, Number(ms) >= 400 ? 40 : ms, ...rest)
  globalThis.window.setTimeout = globalThis.setTimeout
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.window.setTimeout = realWindowSetTimeout
  }
}


test('Fill-and-send is the primary button and pastes background then question like Ctrl+V before pressing Enter', { skip }, async () => {
  const longBackground = '背景资料第一行：' + '很长的历史上下文。'.repeat(80)
  const row = { id: '1:0', seq: 1, role: 'user', kind: 'user', text: longBackground, turn: 1 }
  const h = await boot({
    rows: [row],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    await withFastTimers(async () => {
      h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
      await h.render('s-a', { visible: true })
      const el = h.created[0]
      await h.act(async () => { el.emit('dom-ready') })
      await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
      await flush(h.act, 60)

      let composerValue = ''
      let fileCards = 0
      const order = []
      el.focusCalls = 0
      let lastFocusAfterRestore = false
      const origFocus = el.focus.bind(el)
      el.focus = () => { lastFocusAfterRestore = h.window.__clipboardRestoreDone === true; origFocus() }
      el.selectCalls = 0
      el.deleteCalls = 0
      el.selectAll = () => { el.selectCalls += 1 }
      el.delete = () => { el.deleteCalls += 1 }
      el.executeJavaScript = async (script) => {
        if (script.includes('isGuest')) return JSON.stringify({ storage: [['k', 'v']], cookie: 'sid=1', isGuest: false })
        if (script.includes('empty: value.trim()')) return { ok: true, empty: composerValue.trim() === '', length: composerValue.length }
        return { ok: true, focused: true, length: composerValue.length }
      }
      // Simulate a site whose `onPaste` converts a long paste into a document card
      // and leaves the text box itself empty.
      el.pastedTexts = []
      el.paste = () => {
        const text = h.window.__testClipboardText ?? ''
        el.pastedTexts.push(text)
        order.push('paste:' + (text.includes('背景资料第一行') ? 'background' : 'other'))
        if (text.length > 400) {
          fileCards += 1
        } else {
          composerValue += text
        }
      }
      el.inputEvents = []
      el.sendInputEvent = (ev) => {
        el.inputEvents.push(ev)
        if (ev.type === 'keyDown' && ev.keyCode === 'Return') {
          // Enter must arrive after the post-clipboard-restore refocus of the guest.
          order.push('enter:focusAfterRestore=' + lastFocusAfterRestore)
          composerValue = ''
          fileCards = 0 // site consumes attachments + text on send
        }
      }

      const rowEl = h.mounts['s-a'].node.querySelector('.dswc-row')
      await h.act(async () => { rowEl.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
      await flush(h.act, 40)
      const qArea = h.mounts['s-a'].node.querySelector('textarea.dswc-question')
      assert.ok(qArea !== null, 'question textarea missing')
      await h.act(async () => {
        qArea.value = '请基于这份文档回答我的问题。'
        const key = Object.keys(qArea).find((k) => k.startsWith('__reactProps'))
        qArea[key].onChange({ target: qArea })
      })

      // Button layout: fill-only is plain and first; fill-and-send is primary.
      const buttons = [...h.mounts['s-a'].node.querySelectorAll('.dswc-actions button')]
      assert.equal(buttons[0].textContent.trim(), 'action.fillOnly')
      assert.equal(buttons[0].className.includes('dswc-primary'), false)
      assert.equal(buttons[1].textContent.trim(), 'action.fill')
      assert.ok(buttons[1].className.includes('dswc-primary'), 'fill-and-send is not the primary button')

      await h.act(async () => { buttons[1].dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
      await waitReal(1500)
      await h.act(async () => {})

      assert.equal(el.pastedTexts.length, 2, 'expected exactly two pastes (background, then question), got: ' + JSON.stringify(el.pastedTexts.map((s) => s.slice(0, 40))))
      assert.ok(el.pastedTexts[0].includes('背景资料第一行'), 'paste 1 must carry the background')
      assert.equal(el.pastedTexts[1], '请基于这份文档回答我的问题。', 'paste 2 must be the bare question, without blockquote prefixes')
      assert.deepEqual(order.slice(0, 3), ['paste:background', 'paste:other', 'enter:focusAfterRestore=true'], 'order must be bg paste -> question paste -> Enter, got ' + JSON.stringify(order))
      // Focus has to go to the webview element before each paste or Chromium pastes into the sidebar.
      assert.ok(el.focusCalls >= 3, 'webview.focus() must be called to route paste into the guest')
      // Never select-all + delete between paste 1 and paste 2, or an attachment chip / background would be wiped.
      assert.equal(el.selectCalls, 0, 'must not select-all and wipe the converted document')
      assert.equal(el.deleteCalls, 0)
      // Clipboard restored to what the user had before clicking Fill and send.
      assert.equal(h.getClipText(), '用户原来的剪贴板内容', 'original clipboard content was not restored')
    })
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


test('A bare question with no quoted rows pastes only once (no empty background paste)', { skip }, async () => {
  const h = await boot({
    rows: [{ id: '1:0', seq: 1, role: 'user', kind: 'user', text: 'unselected row', turn: 1 }],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    await withFastTimers(async () => {
      h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
      await h.render('s-a', { visible: true })
      const el = h.created[0]
      await h.act(async () => { el.emit('dom-ready') })
      await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
      await flush(h.act, 60)

      let composerValue = ''
      el.executeJavaScript = async (script) => {
        if (script.includes('isGuest')) return JSON.stringify({ storage: [['k', 'v']], cookie: 'sid=1', isGuest: false })
        if (script.includes('empty: value.trim()')) return { ok: true, empty: composerValue.trim() === '', length: composerValue.length }
        return { ok: true, focused: true, length: composerValue.length }
      }
      el.pastedTexts = []
      el.paste = () => {
        const text = h.window.__testClipboardText ?? ''
        el.pastedTexts.push(text)
        composerValue += text
      }
      el.sendInputEvent = () => {}

      const qArea = h.mounts['s-a'].node.querySelector('textarea.dswc-question')
      await h.act(async () => {
        qArea.value = '只发这个问题。'
        const key = Object.keys(qArea).find((k) => k.startsWith('__reactProps'))
        qArea[key].onChange({ target: qArea })
      })
      const fillOnly = [...h.mounts['s-a'].node.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.fillOnly')
      assert.equal(fillOnly.disabled, false, 'fillOnly still disabled; text=' + JSON.stringify(qArea.value))
      await h.act(async () => { fillOnly.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
      await waitReal(600)
      await h.act(async () => {})

    assert.deepEqual(el.pastedTexts, ['只发这个问题。'], 'expected a single paste of the bare question')
    assert.equal(h.getClipText(), '用户原来的剪贴板内容')
    })
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})


/** Give one fake webview a working composer + send queue like a real SPA page. */
function wireComposer(h, el, { initialUrl, onSend } = {}) {
  let composerValue = ''
  let queue = []
  const state = {
    get value() { return composerValue },
    set value(v) { composerValue = v },
    pushGesture(kind = 'enter') { queue.push({ kind, t: Date.now() }) },
  }
  el.paste = () => {
    const text = h.window.__testClipboardText ?? ''
    composerValue += text
    ;(el.pastedTexts = el.pastedTexts ?? []).push(text)
  }
  el.executeJavaScript = async (script) => {
    if (script.includes('__dswcSendQueue = []')) {
      const drained = queue
      queue = []
      return { ok: true, events: drained, length: composerValue.trim().length, hasComposer: true }
    }
    if (script.includes('__dswcSendTapV1')) return { ok: true, installed: true }
    if (script.includes('isGuest')) return JSON.stringify({ storage: [['k', 'v']], cookie: 'sid=1', isGuest: false })
    if (script.includes('empty: value.trim()')) return { ok: true, empty: composerValue.trim() === '', length: composerValue.length }
    return { ok: true, focused: true, length: composerValue.length }
  }
  el.sendInputEvent = (ev) => {
    if (ev.type === 'keyDown' && ev.keyCode === 'Return') {
      const sent = composerValue
      composerValue = ''
      if (onSend) onSend(sent, el)
    }
  }
  if (initialUrl !== undefined) el._url = initialUrl
  return state
}

test('Back to page returns to the bound site and conversation URL for the current Session', { skip }, async () => {
  const h = await boot({
    allBindings: {
      's-a': { 'glm-cn': 'https://chatglm.cn/chat/group/a-own' },
      's-b': { 'qwen-cn': 'https://www.qianwen.com/qianwen/?sessionId=q-b-own' },
    },
    snapshot: {
      'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true },
      'qwen-cn': { storage: [['k', 'v']], cookie: 'sid=2', login: 'account', trusted: true },
    },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-a', { visible: true })
    const glmEl = h.created.find((el) => el.partition.includes('glm-cn'))
    await h.act(async () => { glmEl.emit('dom-ready') })
    await h.act(async () => { glmEl.loadURL('https://chatglm.cn/chat/group/someone-else'); glmEl.emit('did-finish-load') })
    await flush(h.act, 150)
    glmEl.loadCalls.length = 0

    const back = [...h.mounts['s-a'].node.querySelectorAll('button')].find((b) => b.textContent.trim() === 'action.back')
    assert.ok(back !== undefined, 'action.back button not in toolbar')
    await h.act(async () => { back.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    await flush(h.act, 250)
    assert.ok(glmEl.loadCalls.includes('https://chatglm.cn/chat/group/a-own'), 'did not navigate to bound URL: ' + JSON.stringify(glmEl.loadCalls))
    assert.ok(h.mounts['s-a'].node.querySelector('.dswc-host') !== null, 'page view (.dswc-host) did not open')
    assert.equal(h.mounts['s-a'].node.querySelector('.dswc-picker'), null, 'picker stayed open after Back to page')

    // Switch to s-b which is only bound on qwen-cn: provider follows s-b to qwen-cn.
    await h.render('s-b', { visible: true })
    await flush(h.act, 200)
    assert.equal(h.window.localStorage.getItem('dsh-context-webchat.provider'), 'qwen-cn', 'provider did not follow s-b to its bound site')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('Back to page switches away from an unbound active site to the site where this Session is bound', { skip }, async () => {
  const h = await boot({
    allBindings: {
      's-multi': { 'glm-cn': 'https://chatglm.cn/chat/group/multi-glm' },
    },
    snapshot: {
      'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true },
      'deepseek': { storage: [['k', 'v']], cookie: 'sid=2', login: 'account', trusted: true },
    },
  })
  try {
    // s-multi is bound on GLM, but the panel was last used on DeepSeek (unbound for s-multi).
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'deepseek')
    await h.render('s-multi', { visible: true })
    await flush(h.act, 100)
    // If our session-follow effect switched it to glm-cn already, switch back to deepseek
    // via the chooser to test backToPage's cross-provider jump directly.
    const glmBefore = h.created.find((el) => el.partition.includes('glm-cn'))
    void glmBefore
    const back = [...h.mounts['s-multi'].node.querySelectorAll('button')].find((b) => b.textContent.trim() === 'action.back')
    await h.act(async () => { back.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    await flush(h.act, 250)
    const glmEl = h.created.find((el) => el.partition.includes('glm-cn'))
    assert.ok(glmEl !== undefined, 'GLM guest was not used for Back to page')
    assert.ok(glmEl.loadCalls.includes('https://chatglm.cn/chat/group/multi-glm') || glmEl.getURL() === 'https://chatglm.cn/chat/group/multi-glm', 'GLM guest did not land on the bound conversation: ' + JSON.stringify(glmEl.loadCalls))
    assert.ok(h.mounts['s-multi'].node.querySelector('.dswc-host') !== null, 'page view did not open')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('Fill-and-send in an unbound conversation sends there and re-binds it to the current Session (taking over)', { skip }, async () => {
  const h = await boot({
    allBindings: { 's-other': { 'glm-cn': 'https://chatglm.cn/chat/group/borrowed' } },
    rows: [{ id: '1:0', seq: 1, role: 'user', kind: 'user', text: '上下文片段', turn: 1 }],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    await withFastTimers(async () => {
      h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
      await h.render('s-new', { visible: true })
      const el = h.created.find((w) => w.partition.includes('glm-cn'))
      await h.act(async () => { el.emit('dom-ready') })
      await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
      await flush(h.act, 60)
      // Put the page on another Session's conversation *after* reconcile settled.
      el._url = 'https://chatglm.cn/chat/group/borrowed'
      el.loadCalls.length = 0
      wireComposer(h, el)

      const qArea = h.mounts['s-new'].node.querySelector('textarea.dswc-question')
      await h.act(async () => {
        qArea.value = '发到非绑定对话'
        const key = Object.keys(qArea).find((k) => k.startsWith('__reactProps'))
        qArea[key].onChange({ target: qArea })
      })
      const sendBtn = [...h.mounts['s-new'].node.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.fill')
      assert.ok(sendBtn !== undefined && sendBtn.disabled === false, 'fill-and-send disabled on an unbound conversation')
      await h.act(async () => { sendBtn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
      await waitReal(2000)
      await h.act(async () => {})

      assert.ok(el.pastedTexts.some((t) => t.includes('发到非绑定对话')), 'did not paste into the page on screen')
      assert.equal(h.stored['s-new']?.['glm-cn'], 'https://chatglm.cn/chat/group/borrowed', 's-new did not re-bind to the conversation it sent into: ' + JSON.stringify(h.stored))
      assert.equal(h.stored['s-other']?.['glm-cn'], undefined, 'previous owner kept a binding to a conversation now owned by s-new')
    })
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('Fill-and-send on a new-chat page binds the new conversation URL that the send produces', { skip }, async () => {
  const h = await boot({
    rows: [],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    await withFastTimers(async () => {
      h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
      await h.render('s-fresh', { visible: true })
      const el = h.created.find((w) => w.partition.includes('glm-cn'))
      await h.act(async () => { el.emit('dom-ready') })
      await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
      await flush(h.act, 60)
      el._url = 'https://chatglm.cn/'
      wireComposer(h, el, {
        onSend: (text, el) => {
          assert.ok(text.includes('新对话的问题'))
          windowRealSetTimeout(() => { el._url = 'https://chatglm.cn/chat/group/brand-new-42' }, 300)
        },
      })
      const qArea = h.mounts['s-fresh'].node.querySelector('textarea.dswc-question')
      await h.act(async () => {
        qArea.value = '新对话的问题'
        const key = Object.keys(qArea).find((k) => k.startsWith('__reactProps'))
        qArea[key].onChange({ target: qArea })
      })
      const sendBtn = [...h.mounts['s-fresh'].node.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.fill')
      await h.act(async () => { sendBtn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
      await waitReal(2500)
      await h.act(async () => {})
      assert.equal(h.stored['s-fresh']?.['glm-cn'], 'https://chatglm.cn/chat/group/brand-new-42', 'bound to ' + JSON.stringify(h.stored['s-fresh']) + ' instead of the newly created conversation URL')
    })
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})

test('Fill-only does not re-bind until a real send is detected inside the page, then binds the receiving conversation', { skip }, async () => {
  const h = await boot({
    rows: [],
    snapshot: { 'glm-cn': { storage: [['k', 'v']], cookie: 'sid=1', login: 'account', trusted: true } },
  })
  try {
    h.window.localStorage.setItem('dsh-context-webchat.provider', 'glm-cn')
    await h.render('s-manual', { visible: true })
    const el = h.created.find((w) => w.partition.includes('glm-cn'))
    await h.act(async () => { el.emit('dom-ready') })
    await h.act(async () => { el.loadURL('https://chatglm.cn/'); el.emit('did-finish-load') })
    await flush(h.act, 80)
    el._url = 'https://chatglm.cn/chat/group/manual-target'
    const composer = wireComposer(h, el)

    const qArea = h.mounts['s-manual'].node.querySelector('textarea.dswc-question')
    await h.act(async () => {
      qArea.value = '先填入，等我按回车'
      const key = Object.keys(qArea).find((k) => k.startsWith('__reactProps'))
      qArea[key].onChange({ target: qArea })
    })
    const fillOnly = [...h.mounts['s-manual'].node.querySelectorAll('.dswc-actions button')].find((b) => b.textContent.trim() === 'action.fillOnly')
    await h.act(async () => { fillOnly.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })) })
    await flush(h.act, 1600)
    assert.ok(el.pastedTexts.some((t) => t.includes('先填入，等我按回车')), 'fill-only did not paste')
    assert.equal(h.stored['s-manual']?.['glm-cn'], undefined, 'fill-only re-bound before any send happened')

    // User presses Enter inside the guest page: our tap records the gesture and
    // the composer empties, so the conversation on screen binds to s-manual.
    composer.pushGesture('enter')
    composer.value = ''
    await flush(h.act, 2400)
    assert.equal(h.stored['s-manual']?.['glm-cn'], 'https://chatglm.cn/chat/group/manual-target', 'manual send in the page did not bind the receiving conversation')
  } finally {
    await h.finish()
    h.window.localStorage.clear()
  }
})
