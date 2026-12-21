/**
 * Render the picker with jsdom and read what it actually drew.
 *
 * The other tests are unit tests over the turn model, and they were green while
 * three bugs shipped — because none of them rendered anything. This one drives
 * the real component: open the picker, switch to the turn view, tick a box, and
 * assert on the DOM afterwards. It is the only check that would have caught
 *
 *   - every turn checkbox rendering `off` while the default said on (the choice
 *     was read from the selection instead of from the turn's fields),
 *   - 详细内容 being permanently disabled (its rows only exist after the fetch
 *     that ticking it triggers),
 *   - the turn list coming up empty.
 *
 * Skipped when React is not installed, like `test/render.test.mjs`; `npm run
 * check:render` puts it in place.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const TOOLS = join(root, '.tools', 'node_modules')

// All three are needed, not just React: the whole point of this file is a real
// DOM, and jsdom is as optional here as React is.
const missing = ['react', 'react-dom', 'jsdom'].filter((name) => !existsSync(join(TOOLS, name)))
const skip = missing.length === 0
  ? false
  : `${missing.join(', ')} not installed locally; run \`npm run check:render\``

const plain = JSON.parse(readFileSync(join(here, 'fixtures', 'real-plain.json'), 'utf8'))
const advanced = JSON.parse(readFileSync(join(here, 'fixtures', 'real-advanced.json'), 'utf8'))

/**
 * Boot jsdom, the bundle and a fake host, then hand back the tools to drive it.
 * @returns `{ document, window, React, act, click, open }`.
 */
const fetchLogPlaceholder = null
async function harness({ provider = 'deepseek' } = {}) {
  const fetchLog = []
  const { JSDOM } = await import('file://' + join(TOOLS, 'jsdom', 'lib', 'api.js').replaceAll('\\', '/'))
  const React = (await import('file://' + join(TOOLS, 'react', 'index.js').replaceAll('\\', '/'))).default
  const { createRoot } = await import('file://' + join(TOOLS, 'react-dom', 'client.js').replaceAll('\\', '/'))
  const { act } = React

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Element = window.Element
  globalThis.getComputedStyle = window.getComputedStyle.bind(window)
  const mm = () => ({ matches: false, addListener: () => {}, removeListener: () => {} })
  globalThis.matchMedia = mm
  window.matchMedia = mm
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // The bridge, on the real global: `bridge()` reads `globalThis.dshDesktop`.
  globalThis.dshDesktop = {
    protocolVersion: 1,
    browser: { acquire: async () => ({ partition: 'p', lease: 'l' }), release: () => {} },
  }

  const element = {
    style: {}, setAttribute: () => {}, getAttribute: () => null,
    addEventListener: () => {}, removeEventListener: () => {},
    loadURL: () => Promise.resolve(), reload: () => {},
    getURL: () => 'https://chat.deepseek.com/a/chat/s/abc',
    insertText: () => {}, sendInputEvent: () => {},
    executeJavaScript: () => Promise.resolve(''), focus: () => {},
  }
  const storage = window.localStorage
  if (provider !== null) storage.setItem('dsh-context-webchat.provider', provider)
  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  let registered
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { registered = entry } },
    localStorage: storage,
    // The batch listens for Shift's release on this window, so it has to be a
    // real event target rather than a no-op — otherwise every test here would
    // silently run inside one never-ending batch.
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
  // The host answers the advanced request with the advanced set: serving one
  // fixed payload regardless of the query hides every re-fetch bug.
  const fetchStub = async (url) => {
    fetchLog.push(String(url))
    return { ok: true, status: 200, json: async () => (String(url).includes('advanced=1') ? advanced : plain) }
  }
  const run = new Function('window', 'navigator', 'document', 'matchMedia', 'fetch', 'localStorage', source)
  run(
    fakeWindow, window.navigator,
    {
      querySelector: () => null,
      createElement: () => element,
      head: { appendChild: () => {} },
      body: { appendChild: () => {}, removeChild: () => {} },
      documentElement: { appendChild: () => {}, removeChild: () => {} },
      addEventListener: () => {}, removeEventListener: () => {},
    },
    mm, fetchStub, storage,
  )

  const plugin = registered.factory(require)
  let body
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (name, fn) => fn(),
      register: (options, component) => {
        if (options.key === 'dsh-context-webchat') body = component
        return () => {}
      },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTabIn: () => {} },
  })

  const rootNode = document.getElementById('root')
  const reactRoot = createRoot(rootNode)

  const click = async (node, init = {}) => {
    await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...init })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
  }

  /** Release Shift, which is what closes a batch. */
  const releaseShift = async () => {
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'Shift' }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
  }

  /** Press Shift, which also closes one — see the recovery path in the body. */
  const pressShift = async () => {
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Shift' }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
  }

  await act(async () => {
    reactRoot.render(React.createElement(body, {
      sessionId: 's1',
      t: (key, values) => (values === undefined
        ? String(key)
        : String(key).replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])))),
      useTabInfo: () => ({ tab: { sessionId: 's1', visible: false } }),
    }))
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)) })

  /** Open the picker from the toolbar; the panel already opens on it. */
  const openPicker = async () => {
    const button = [...document.querySelectorAll('button')].find((node) => node.textContent.includes('action.send'))
    if (button !== undefined) await click(button)
  }

  /** Switch to the turn view. */
  const openTurns = async () => {
    const tab = [...document.querySelectorAll('.dswc-segment')].find((node) => node.textContent.includes('view.turns'))
    assert.ok(tab !== undefined, 'no turn view tab')
    await click(tab)
  }

  return { window, document, React, act, click, pressShift, releaseShift, root: reactRoot, openPicker, openTurns, fetchLog }
}

test('the picker draws rows and a view strip', { skip }, async () => {
  const { document, act, root, openPicker } = await harness()
  try {
    await openPicker()
    assert.ok(document.querySelectorAll('.dswc-row').length > 0, 'no rows were drawn')
    assert.ok(document.querySelector('.dswc-viewBar') !== null, 'no view strip')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('a first run shows the site chooser, and choosing a site opens the quote list', { skip }, async () => {
  const { document, click, act, root } = await harness({ provider: null })
  try {
    assert.ok(document.querySelector('.dswc-providerPanel') !== null, 'first run must offer the site chooser')
    assert.equal(document.querySelectorAll('.dswc-providerGroup').length, 2, 'the two groups are missing')
    const deepseek = [...document.querySelectorAll('.dswc-providerRow')]
      .find((node) => node.textContent.includes('DeepSeek'))
    assert.ok(deepseek !== undefined, 'DeepSeek is not listed')
    assert.match(deepseek.textContent, /provider\.bad/, 'DeepSeek must wear its warning')
    const pick = [...document.querySelectorAll('.dswc-providerPick')]
      .find((node) => node.textContent.includes('智谱清言'))
    assert.ok(pick !== undefined, 'the first domestic site is missing')
    await click(pick)
    assert.equal(document.querySelector('.dswc-providerPanel'), null, 'the chooser stayed open')
    assert.ok(document.querySelector('.dswc-picker') !== null, 'the quote list did not open')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('the turn view opens with nothing selected, even with a stale saved preset', { skip }, async () => {
  const { window, document, act, click, root, openPicker, openTurns } = await harness()
  try {
    // Even if a previous build saved "standard" or "full" in this browser,
    // opening the turn view must not restore it and tick rows for the user.
    window.localStorage.setItem('dsh-context-webchat.turnPreset', JSON.stringify({ preset: 'full' }))
    await openPicker()
    await openTurns()
    const turns = [...document.querySelectorAll('.dswc-turn')]
    assert.ok(turns.length > 0, 'the turn view drew no turns')
    assert.equal(ticked(document).length, 0, 'opening the turn view auto-selected rows')
    assert.equal(document.querySelector('.dswc-toolbar .dswc-muted')?.textContent, 'picker.selected')
    for (const turn of turns) {
      assert.equal(turn.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false')
      for (const box of turn.querySelectorAll('.dswc-field')) {
        assert.equal(box.getAttribute('data-state'), 'off', box.getAttribute('data-field') + ' was ticked on opening')
        assert.equal(box.querySelector('input[type="checkbox"]').checked, false)
      }
    }
    // Returning to messages and back to turns still selects nothing new.
    await click([...document.querySelectorAll('.dswc-segment')].find((node) => node.textContent.includes('view.messages')))
    await openTurns()
    assert.equal(ticked(document).length, 0, 'switching back to turns auto-selected rows')
  } finally {
    window.localStorage.removeItem('dsh-context-webchat.turnPreset')
    await act(async () => { root.unmount() })
  }
})

test('a turn has a whole-turn tick beside its four kind boxes; only explicit clicks select', { skip }, async () => {
  const { document, act, click, root, openPicker, openTurns } = await harness()
  try {
    await openPicker()
    await openTurns()
    const turns = [...document.querySelectorAll('.dswc-turn')]
    const turn = turns.at(-1)
    const pick = turn.querySelector('.dswc-turnPick')
    const caret = turn.querySelector('.dswc-caret')
    assert.ok(pick !== null, 'no whole-turn tick')
    assert.ok(caret !== null, 'no fold control')
    assert.equal(pick.getAttribute('role'), 'checkbox')
    assert.equal(pick.getAttribute('aria-checked'), 'false', 'a fresh turn came pre-ticked')
    assert.equal(turn.querySelectorAll('.dswc-field').length, 4, 'the four kind boxes are gone')
    assert.equal(ticked(document).length, 0, 'nothing was clicked, yet rows are ticked')

    // The fold is a separate button and does not tick anything.
    await click(caret)
    const folded = [...document.querySelectorAll('.dswc-turn')].at(-1)
    assert.equal(folded.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false', 'folding a turn ticked it')
    assert.equal(folded.querySelector('.dswc-turnRows') !== null, true, 'the fold did not open the rows')
    const openedRows = [...folded.querySelectorAll('.dswc-turnRows .dswc-row')]
    assert.equal(openedRows.length > 0, true, 'the opened turn has no rows')
    assert.equal(openedRows.every((node) => node.getAttribute('aria-checked') === 'false'), true)
    assert.equal(ticked(document).length, 0, 'expanding a turn ticked its rows')

    // Ticking the whole turn ticks every row of that turn and only that turn.
    const target = [...document.querySelectorAll('.dswc-turn')].at(-1)
    await click(target.querySelector('.dswc-turnPick'))
    const whole = [...document.querySelectorAll('.dswc-turn')].at(-1)
    assert.equal(whole.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'true')
    const expectedIds = new Set([...whole.querySelectorAll('.dswc-row')].map((node) => node.getAttribute('data-id')))
    assert.equal(expectedIds.size > 0, true)
    for (const row of whole.querySelectorAll('.dswc-row')) assert.equal(row.getAttribute('aria-checked'), 'true')
    for (const other of turns.slice(0, -1)) {
      assert.equal(other.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false', 'ticking one turn affected another')
    }
    const states = Object.fromEntries([...whole.querySelectorAll('.dswc-field')].map((node) => [
      node.getAttribute('data-field'), node.getAttribute('data-state'),
    ]))
    assert.equal(states.input, 'on')
    assert.equal(states.final, 'on')
    assert.equal(states.process, 'on')
    assert.equal(states.detail, 'off', 'ticking a turn must not request expensive detail rows')

    // Unticking the whole turn clears every row it carries and all its boxes.
    await click(whole.querySelector('.dswc-turnPick'))
    const cleared = [...document.querySelectorAll('.dswc-turn')].at(-1)
    assert.equal(cleared.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false')
    assert.equal(cleared.querySelectorAll('.dswc-turnRows .dswc-row[aria-checked="true"]').length, 0)
    assert.equal([...cleared.querySelectorAll('.dswc-field')].every((node) => node.getAttribute('data-state') === 'off'), true)
    assert.equal(ticked(document).length, 0)
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('a field box ticks that kind only in its turn; detail is fetched only after an explicit click', { skip }, async () => {
  const { document, act, click, root, openPicker, openTurns, fetchLog } = await harness()
  try {
    await openPicker()
    await openTurns()
    assert.equal(fetchLog.some((url) => String(url).includes('advanced=1')), false, 'merely opening turns fetched detail rows')
    const turns = () => [...document.querySelectorAll('.dswc-turn')]
    const newest = turns().at(-1)
    const inputBox = newest.querySelector('.dswc-field[data-field="input"]')
    assert.equal(inputBox.querySelector('input[type="checkbox"]').checked, false)
    await click(inputBox.querySelector('input[type="checkbox"]'))
    const afterInput = turns().at(-1)
    assert.equal(afterInput.querySelector('.dswc-field[data-field="input"]').getAttribute('data-state'), 'on', 'clicking 用户输入 did not tick it')
    assert.equal(afterInput.querySelector('.dswc-field[data-field="process"]').getAttribute('data-state'), 'off', 'clicking 用户输入 ticked unrelated kinds')
    for (const other of turns().slice(0, -1)) {
      assert.equal(other.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false', 'editing a field in one turn touched another turn')
    }
    // Detail rows arrive only when the detail box is clicked; the arriving rows
    // start unticked, and the box reads on because the rows are really ticked.
    const detailBox = afterInput.querySelector('.dswc-field[data-field="detail"]')
    assert.equal(detailBox.querySelector('input[type="checkbox"]').checked, false)
    assert.equal(detailBox.querySelector('input[type="checkbox"]').disabled, false)
    await act(async () => { detailBox.querySelector('input[type="checkbox"]').click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)) })
    assert.equal(fetchLog.some((url) => String(url).includes('advanced=1')), true, 'clicking detail did not fetch detail rows')
    const withDetail = turns().at(-1)
    const afterBox = withDetail.querySelector('.dswc-field[data-field="detail"]')
    assert.equal(afterBox.querySelector('input[type="checkbox"]').checked, true, 'the detail tick did not survive a render')
    assert.equal(afterBox.getAttribute('data-state'), 'on', 'the drawn box disagrees with the control')
    // Only this turn gained the detail rows: older turns remain unticked.
    for (const other of turns().slice(0, -1)) {
      assert.equal(other.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'false', 'fetching detail auto-selected other turns')
    }
  } finally {
    await act(async () => { root.unmount() })
  }
})

/**
 * The ticked rows, by position in the whole list.
 *
 * Read from `aria-checked` rather than from any internal state: the model under
 * test is what the reader sees, and the whole class of bug this file exists for
 * was a state that was right while the drawn box was wrong.
 * @param document - the harness document.
 * @returns sorted row indices that are ticked.
 */
function ticked(document) {
  return [...document.querySelectorAll('.dswc-row')]
    .filter((node) => node.getAttribute('aria-checked') === 'true')
    .map((node) => Number(node.getAttribute('data-index')))
    .sort((a, b) => a - b)
}

/**
 * The row at `index` in the whole list, whether or not it is mounted.
 * @param document - the harness document.
 * @param index - the row's position.
 * @returns the row element.
 */
function rowAt(document, index) {
  const node = [...document.querySelectorAll('.dswc-row')]
    .find((candidate) => candidate.getAttribute('data-index') === String(index))
  assert.ok(node !== undefined, `row ${index} is not mounted`)
  return node
}

test('a shift range paints every row from the anchor to the far end, both included', { skip }, async () => {
  const { document, act, click, pressShift, releaseShift, root, openPicker } = await harness()
  try {
    await openPicker()
    const indices = [...document.querySelectorAll('.dswc-row')].map((node) => Number(node.getAttribute('data-index')))
    assert.ok(indices.length >= 4, 'the fixture is too short for a range')
    const [a, b, c, d] = indices.slice(-4)

    // The classic gesture: press the first row normally, hold Shift, press the
    // third. The anchor is b, the far end d, and b..d all become ticked.
    await click(rowAt(document, b))
    assert.deepEqual(ticked(document), [b], 'a plain press should tick exactly that row')
    await pressShift()
    await click(rowAt(document, d), { shiftKey: true })
    assert.deepEqual(ticked(document), [b, c, d], 'the range skipped one of its ends')

    // Still holding Shift, click nearer the anchor: the far end moves back and
    // the range shrinks; d returns to the state it had when the range opened.
    await click(rowAt(document, c), { shiftKey: true })
    assert.deepEqual(ticked(document), [b, c], 'a second shift-click accumulated instead of redrawing')

    // Letting go of Shift starts a new batch from the row pressed last; a new
    // Shift-click over the first row is measured from c, not from the old anchor.
    await releaseShift()
    await pressShift()
    await click(rowAt(document, a), { shiftKey: true })
    await releaseShift()
    assert.deepEqual(ticked(document), [a, b, c], 'the old anchor outlived the batch')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('a shift range gives a mixed span one state instead of flipping each row', { skip }, async () => {
  const { document, act, click, pressShift, releaseShift, root, openPicker } = await harness()
  try {
    await openPicker()
    const indices = [...document.querySelectorAll('.dswc-row')].map((node) => Number(node.getAttribute('data-index')))
    assert.ok(indices.length >= 4, 'the fixture is too short for a range')
    const [a, b, c, d] = indices.slice(-4)

    // Tick c by itself first, then press b (which ticks it and becomes the
    // anchor) and Shift-press d: d was unticked when the range opened, so the
    // whole b..d span is ticked — c must not be flipped back off.
    await click(rowAt(document, c))
    assert.deepEqual(ticked(document), [c])
    await click(rowAt(document, b))
    assert.deepEqual(ticked(document), [b, c])
    await pressShift()
    await click(rowAt(document, d), { shiftKey: true })
    assert.deepEqual(ticked(document), [b, c, d], 'a mixed span was flipped row by row instead of made uniform')

    // And the other direction: press a ticked row to untick it (c becomes the
    // anchor), then Shift-press b, which was ticked when this range opened, so
    // b..c are cleared and d keeps its tick.
    await releaseShift()
    await click(rowAt(document, c))
    assert.deepEqual(ticked(document), [b, d])
    await pressShift()
    await click(rowAt(document, b), { shiftKey: true })
    await releaseShift()
    assert.deepEqual(ticked(document), [d], 'the range did not clear what it covered')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('the turn strip shows four unselected batch boxes, not a persistent default', { skip }, async () => {
  const { document, act, root, openPicker, openTurns } = await harness()
  try {
    await openPicker()
    const bar = document.querySelector('.dswc-viewBar')
    assert.equal(bar.querySelector('.dswc-defaultFields'), null, 'the message view grew a default control')
    assert.ok([...bar.querySelectorAll('button')]
      .some((node) => node.textContent.includes('action.lastWithCount')),
    'the message view lost its 选末尾 control')
    await openTurns()
    const turnBar = document.querySelector('.dswc-viewBar')
    const group = turnBar.querySelector('.dswc-defaultFields')
    assert.ok(group !== null, 'the turn view has no kind boxes on its strip')
    const boxes = [...group.querySelectorAll('.dswc-field')]
    assert.equal(boxes.length, 4, 'the strip does not hold the four kind boxes')
    const states = Object.fromEntries(boxes.map((node) => [node.getAttribute('data-field'), node.getAttribute('data-state')]))
    assert.deepEqual(states, { input: 'off', final: 'off', process: 'off', detail: 'off' }, 'a strip box starts selected without the reader choosing it')
    for (const box of boxes) assert.equal(box.querySelector('input[type="checkbox"]').checked, false)
    assert.equal(group.querySelectorAll('button').length, 0, 'the default group grew extra buttons')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('clicking a kind on the turn strip explicitly selects it across listed turns and unchecking removes it', { skip }, async () => {
  const { document, act, root, openPicker, openTurns } = await harness()
  try {
    await openPicker()
    await openTurns()
    const kind = (scope, field) => scope.querySelector('.dswc-field[data-field="' + field + '"]')
    const turns = () => [...document.querySelectorAll('.dswc-turn')]
    assert.equal(turns().every((turn) => kind(turn, 'process').getAttribute('data-state') === 'off'), true, '过程对话 started ticked by itself')
    const control = document.querySelector('.dswc-defaultFields .dswc-field[data-field="process"] input[type="checkbox"]')
    assert.equal(control.checked, false, '过程对话 strip box started checked')
    await act(async () => { control.click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)) })
    // Strip box reads on from the real selection, not from a persisted default.
    assert.equal(kind(document.querySelector('.dswc-defaultFields'), 'process').getAttribute('data-state'), 'on')
    assert.equal(turns().every((turn) => kind(turn, 'process').getAttribute('data-state') === 'on'), true)
    await act(async () => { control.click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)) })
    assert.equal(kind(document.querySelector('.dswc-defaultFields'), 'process').getAttribute('data-state'), 'off')
    assert.equal(turns().every((turn) => kind(turn, 'process').getAttribute('data-state') === 'off'), true)
    assert.equal([...turns()].some((turn) => turn.querySelector('.dswc-turnPick').getAttribute('aria-checked') === 'true'), false, 'unchecking the strip box left turns ticked')
  } finally {
    await act(async () => { root.unmount() })
  }
})

test('a turn edited by hand is not changed by later actions on other turns', { skip }, async () => {
  const { document, act, click, root, openPicker, openTurns } = await harness()
  try {
    await openPicker()
    await openTurns()
    const turns = () => [...document.querySelectorAll('.dswc-turn')]
    const kind = (turn, field) => turn.querySelector('.dswc-field[data-field="' + field + '"]')
    const input = (turn) => kind(turn, 'input').querySelector('input[type="checkbox"]')
    const newest = turns().at(-1)
    await click(input(newest))
    assert.equal(kind(turns().at(-1), 'input').getAttribute('data-state'), 'on')
    assert.equal(kind(turns().at(-1), 'process').getAttribute('data-state'), 'off')
    assert.equal(kind(turns().at(-1), 'final').getAttribute('data-state'), 'off')
    assert.equal(turns().slice(0, -1).some((turn) => turn.querySelector('.dswc-turnPick').getAttribute('aria-checked') !== 'false'), false)
    const previous = turns().at(-2)
    await click(previous.querySelector('.dswc-turnPick'))
    assert.equal(previous.querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'true')
    assert.equal(kind(turns().at(-1), 'input').getAttribute('data-state'), 'on')
    assert.equal(kind(turns().at(-1), 'process').getAttribute('data-state'), 'off', 'editing another turn changed the newest turn')
    await click(input(turns().at(-1)))
    assert.equal(kind(turns().at(-1), 'input').getAttribute('data-state'), 'off')
    assert.equal(turns().at(-2).querySelector('.dswc-turnPick').getAttribute('aria-checked'), 'true')
    assert.equal(kind(turns().at(-2), 'input').getAttribute('data-state'), 'on')
  } finally {
    await act(async () => { root.unmount() })
  }
})

