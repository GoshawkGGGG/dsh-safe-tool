/**
 * Real-DOM render tests for the built browser half.
 *
 * These mount the slot components with REAL React (`react-dom/client`) into a
 * REAL DOM (`jsdom`), because the failure modes that matter here only appear
 * once effects run:
 *
 * 1. Request storm: an unstable prop identity flowing into a hook dependency
 *    makes the mount effect re-run on every render, and each run fetches →
 *    setState → re-render → fetch … hundreds of Host requests per second.
 *    Asserted by counting `fetch` calls over a real time window.
 * 2. Slot abdication: throwing during render makes the slot owner drop the
 *    entry, so the settings card silently disappears. Covered by
 *    `client-render.test.mjs` (SSR) and by rendering here for real.
 *
 * @module dsh-safe-tool/test
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { requireBuiltArtifact } from './helpers/preconditions.mjs'

/** Faithful Client locale stand-in: records dictionaries and translates zh. */
function fakeLocale() {
  const dicts = new Map()
  return {
    register(ns, localeOrDicts, dict) {
      const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts)
      for (const [locale, dictionary] of pairs) dicts.set(`${ns}:${locale}`, dictionary)
      return () => {}
    },
    bind(ns) {
      return (key) => dicts.get(`${ns}:zh`)?.[key] ?? key
    },
    getSnapshot: () => ({ active: 'zh', locales: [], revision: 0 }),
    subscribe: () => () => {},
  }
}

/** One stub shared by the mount helper and the injected `t` face. */
const sharedLocale = fakeLocale()
const translateZh = sharedLocale.bind('dsh-safe-tool')

const nodeRequire = createRequire(import.meta.url)
const CLIENT = new URL('../lib/client.js', import.meta.url)
requireBuiltArtifact(new URL('../lib/client.js', import.meta.url), 'lib/client.js')

// React and the DOM must be shared between the bundle and the driver, so the
// bundle's `require('react')` resolves to the same instance we render with.
const React = nodeRequire('react')
const ReactDOMClient = nodeRequire('react-dom/client')

/** Flush React work + timers without act (production React rejects act). */
async function settle(ms = 0) {
  await new Promise(r => setTimeout(r, ms))
}

/** Install fresh jsdom globals; returns a teardown. */
function installDom() {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:3080/',
    pretendToBeVisual: true,
  })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  const define = (key, value) => {
    // Some globals (navigator) are accessor-only on modern Node; define
    // explicitly instead of assigning.
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  }
  define('window', dom.window)
  define('document', dom.window.document)
  define('navigator', dom.window.navigator)
  define('HTMLElement', dom.window.HTMLElement)
  define('Node', dom.window.Node)
  define('Event', dom.window.Event)
  define('MouseEvent', dom.window.MouseEvent)
  define('IS_REACT_ACT_ENVIRONMENT', false)
  return () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
    }
    dom.window.close()
  }
}

/** Minimal SnapshotStore replacement is NOT used: the real one is loaded. */
function loadClientModule() {
  const src = readFileSync(CLIENT, 'utf8')
  const loaded = []
  globalThis.window.__ModuleLoader__ = { load: (def) => loaded.push(def) }
  new Function('window', src)(globalThis.window)
  assert.equal(loaded.length, 1)
  const def = loaded[0]
  const requireShim = (name) => {
    if (name === 'react') return React
    if (name === 'react/jsx-runtime') return nodeRequire('react/jsx-runtime')
    if (name === 'react-dom') return nodeRequire('react-dom')
    if (name === 'react-dom/client') return ReactDOMClient
    if (name === '@deepseek-ai/cordis') return {}
    if (name === '@deepseek-ai/dsh-client-store') return nodeRequire('@deepseek-ai/dsh-client-store')
    throw new Error(`module not in fake table: ${name}`)
  }
  return def.factory(requireShim)
}

/** Count fetch calls; serves the plugin bridge endpoints. */
function installFetchCounter() {
  const state = { urls: [], bodies: [] }
  globalThis.fetch = async (url, init) => {
    state.urls.push(String(url))
    const u = String(url)
    if (u.endsWith('/stats-list')) {
      return { json: async () => ({ ok: true, sessions: { s1: { total: 1, approved: 1, denied: 0, errorDenied: 0 } } }) }
    }
    if (u.endsWith('/reviews-list')) {
      return {
        json: async () => ({
          ok: true,
          records: [{
            id: 'r-1',
            time: Date.now(),
            sessionId: 'sess-1',
            tool: 'bash',
            arguments: '{"command":"ls -la"}',
            approve: true,
            fallback: false,
            reason: '安全',
            source: 'ai',
            durationMs: 12,
          }],
        }),
      }
    }
    if (u.endsWith('/reviews-summary')) {
      return {
        json: async () => ({
          ok: true,
          sessions: [{ sessionId: 's1', count: 3, latest: Date.now() }],
        }),
      }
    }
    if (u.endsWith('/git-versions')) {
      return { json: async () => ({ ok: true, versions: [] }) }
    }
    if (u.endsWith('/criteria-read')) {
      return { json: async () => ({ ok: true, content: '# 审核标准\n\n保持最小权限。', default: '# 审核标准\n\n保持最小权限。', customized: false }) }
    }
    if (u.endsWith('/reviews-export')) {
      return {
        ok: true,
        headers: { get: (name) => (name === 'content-disposition' ? 'attachment; filename="dsh-safe-tool-review-sess-1.jsonl"' : null) },
        blob: async () => new globalThis.window.Blob(['{"tool":"bash"}\n']),
      }
    }
    if (u.endsWith('/criteria-write') || u.endsWith('/criteria-reset') || u.endsWith('/reviews-clear')) {
      state.bodies.push({ route: u.slice(u.lastIndexOf('/')), body: init && typeof init.body === 'string' ? init.body : '{}' })
    }
    return { json: async () => ({ ok: true }) }
  }
  return state
}

/** A ConfigForm fake with the contract the header button relies on. */
function makeConfigForm(initial = { enabled: true }) {
  let value = { ...initial }
  let snapshot = { status: 'ready', value, base: undefined, user: undefined, revision: 1, writable: true }
  const subs = new Set()
  const publish = () => {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, value: { ...value } }
    for (const fn of subs) fn()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn) },
    set: async (field, v) => { value = { ...value, [field]: v }; publish(); return true },
    unset: async (field) => { const next = { ...value }; delete next[field]; value = next; publish(); return true },
    mutate: async (ops) => { for (const op of ops) { if (op.op === 'set') value = { ...value, [op.path[0]]: op.value } } publish(); return true },
  }
}

/** A ConfigPageForm face as the plugin-manager page builds it. */
function makePageForm(value) {
  return {
    state: { status: 'ready', value, base: undefined, user: undefined, revision: 5, writable: true },
    mutate: async () => true,
  }
}

/** One stable snapshot store per test process, as the renderer binds one per hook. */
// The real store package is loaded here so the DOM test exercises the Host's
// actual observable contract. It is also why `zustand` and `immer` stay declared
// as devDependencies: the package requires them at load time under pnpm's strict
// layout, even though this plugin's own client sources no longer import it.
React.__testStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore({ loading: false, sessions: {} })

const READY_CONFIG = {
  enabled: true, provider: '', model: '', maxTokens: 2048, timeoutMs: 30000,
  humanTimeoutMs: 30000, filterMode: 'deny-list', tools: ['bash', 'write'],
  autoAllowPatterns: [], deleteReviewRecords: true,
  reviewRecordLimit: 500, reviewRecordMaxBytes: 0, reviewRecordRetention: 'on-session-delete',
  // The tallies live in the same settings document; the card must ignore them.
  sessions: { 'sess-1': { total: 2, approved: 1, denied: 1, errorDenied: 0 } },
}

/**
 * Mount one slot entry for real and let effects run for `ms`.
 * @returns the fetch counter, captured slot registrations, and the unmount.
 */
async function mount(ms, pick, props, configForm) {
  const teardownDom = installDom()
  const counter = installFetchCounter()
  const modExports = loadClientModule()

  const live = []
  const form = configForm ?? makeConfigForm()
  // Track plugin-scope disposers: the real client scope disposes them, and an
  // undisposed timer would keep this test process alive forever.
  const disposers = []
  // Faithful stand-in for the forwarded-event face the client injects
  // (`ctx.remote.$on`), so tests can emit the very events the Host forwards.
  const listeners = new Map()
  const remote = {
    $on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    pluginManager: { listBundles: async () => ({ ok: true, value: [] }) },
  }
  const emitForwarded = (event, ...args) => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  const fakeCtx = {
    slots: {
      inject: (slot, cb) => {
        live.push({ slot, cb })
        return () => {
          const index = live.findIndex(entry => entry.slot === slot && entry.cb === cb)
          if (index >= 0) live.splice(index, 1)
        }
      },
      register: (spec, component) => ({ spec, component }),
    },

    locale: sharedLocale,
    configForms: { get: () => form },
    remote,
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      else if (Array.isArray(d)) for (const item of d) if (typeof item === 'function') disposers.push(item)
      return d
    },
  }
  modExports.apply(fakeCtx)

  const entry = live.find(l => l.slot === pick)
  assert.ok(entry, `slot ${pick} registered`)
  const reg = entry.cb()

  const container = globalThis.document.getElementById('root')
  const root = ReactDOMClient.createRoot(container)
  root.render(React.createElement(reg.component, props))
  // Let the mount effects and any storm play out in real time.
  await settle(ms)

  return {
    counter,
    live,
    form,
    listeners,
    emitForwarded,
    /** Render another instance of the same registration (the page does this twice). */
    async render(props, ms = 200) {
      const holder = globalThis.document.createElement('div')
      globalThis.document.body.appendChild(holder)
      const next = ReactDOMClient.createRoot(holder)
      next.render(React.createElement(reg.component, props))
      await settle(ms)
      return () => { next.unmount(); holder.remove() }
    },
    async unmount() {
      root.unmount()
      await settle(20)
      // Simulate plugin-scope disposal so no timer outlives the test.
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* best-effort */ }
      }
      teardownDom()
    },
  }
}

test('settings card does not storm the Host with requests on mount', async () => {
  const mounted = await mount(
    1000,
    'plugins.row.config',
    { view: 'page', form: makePageForm(READY_CONFIG) },
  )
  try {
    const statsCalls = mounted.counter.urls.filter(u => u.endsWith('/stats-list'))
    assert.ok(
      statsCalls.length <= 3,
      `stats-list must be fetched a bounded number of times, got ${statsCalls.length} in 1s`,
    )
    assert.ok(
      mounted.counter.urls.length <= 3,
      `total Host requests must stay tiny, got ${mounted.counter.urls.length} in 1s`,
    )
  } finally {
    await mounted.unmount()
  }
})

test('saving the settings card does not storm the Host with requests', async () => {
  // The reported failure was exactly this: press Save and the Host receives
  // hundreds of requests. A save updates the page's config mirror, which
  // re-renders the card with fresh prop identities — any effect that depends on
  // such an identity re-runs, and with a fetch inside it, that is a storm.
  let mutations = 0
  let savedOps
  const pageForm = {
    state: { status: 'ready', value: READY_CONFIG, base: undefined, user: undefined, revision: 7, writable: true },
    mutate: async (ops) => { mutations += 1; savedOps = ops; return true },
  }
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: pageForm })
  try {
    const before = mounted.counter.urls.length
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))

    // Dirty the draft through a real field, then save.
    const toggle = [...globalThis.document.querySelectorAll('button[role="switch"]')][0]
    assert.ok(toggle, 'enable switch rendered')
    click(toggle)
    await new Promise(r => setTimeout(r, 30))

    const save = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(save, 'save button rendered')
    click(save)
    await new Promise(r => setTimeout(r, 400))

    assert.equal(mutations, 1, 'exactly one write for one save')
    assert.equal(savedOps.length, 19, 'only the 19 user fields are written')
    assert.ok(
      !savedOps.some(op => op.path[0] === 'sessions'),
      'the card never writes the tallies field it does not own',
    )
    const after = mounted.counter.urls.length
    assert.ok(
      after - before <= 3,
      `a save must not storm the Host: ${after - before} requests in 400ms after Save`,
    )
  } finally {
    await mounted.unmount()
  }
})

test('the card lists the counters and the records of a session together', async () => {
  // The trail and the counters describe the same reviews, so the plugin page
  // shows them in one row and clears them with one action. The manager sits
  // at the very bottom of the card as a collapsible group, expanded by
  // default like the editor's own master-switch group.
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: makePageForm(READY_CONFIG) })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /审批统计与审核记录/, 'the combined manager is rendered')
    assert.match(html, /总计/, 'the counters are listed')
    assert.match(html, /审核记录/, 'the records are listed')
    assert.match(html, /s1/, 'the session is listed')
    assert.ok(
      mounted.counter.urls.some(url => url.endsWith('/reviews-summary')),
      'the manager reads the stored records',
    )

    const details = [...globalThis.document.querySelectorAll('details.dshst-group')]
      .find(d => d.querySelector('summary')?.textContent === '审批统计与审核记录')
    assert.ok(details, 'the manager renders as a collapsible group')
    assert.equal(details.open, true, 'the manager is expanded by default')
    const detailsInOrder = [...globalThis.document.querySelectorAll('details.dshst-group')]
    assert.ok(
      detailsInOrder.indexOf(details) === detailsInOrder.length - 1,
      'the manager is the last collapsible card on the page',
    )
  } finally {
    await mounted.unmount()
  }
})

test('the timeout fields are edited in seconds and stored in milliseconds', async () => {
  // The review timeout is chosen in seconds (no model answers in single-digit
  // milliseconds), so the editor divides by 1000 to display and multiplies by
  // 1000 to store; the profile keeps its ms semantics either way.
  let savedOps
  const pageForm = {
    state: { status: 'ready', value: READY_CONFIG, base: undefined, user: undefined, revision: 7, writable: true },
    mutate: async (ops) => { savedOps = ops; return true },
  }
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: pageForm })
  try {
    const inputs = [...globalThis.document.querySelectorAll('input[type="number"]')]
    const timeoutInput = inputs.find(el => el.value === '30')
    assert.ok(timeoutInput, 'the stored 30000 ms renders as 30 seconds')
    assert.equal(inputs.filter(el => el.value === '30').length, 2, 'both timeouts render as seconds')

    // React 19 ships no Simulate, and a synthetic 'input' Event dispatched in
    // jsdom does not trip React's value-tracker change detection; the reliable
    // way to exercise this path is to invoke the fiber's own onChange prop,
    // which is exactly what a real edit reaches it through.
    const setNativeValue = (el, value) => {
      const fiberKey = Object.keys(el).find(key => key.startsWith('__reactFiber$'))
      const onChange = fiberKey !== undefined ? el[fiberKey]?.memoizedProps?.onChange : undefined
      assert.ok(onChange, 'the input carries a React onChange handler')
      onChange({ target: { value } })
    }
    setNativeValue(timeoutInput, '45')
    await settle(50)

    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const save = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(save, 'save button rendered')
    click(save)
    await settle(300)

    const op = savedOps?.find(op => op.path?.[0] === 'timeoutMs')
    assert.ok(op, 'the save writes the timeout field')
    assert.equal(op.value, 45000, '45 seconds are stored as 45000 ms')
  } finally {
    await mounted.unmount()
  }
})

test('the record size limit is edited in a picked unit and stored in bytes', async () => {
  // The size cap is chosen in KB/MB/GB (1 MB = 1024 KB); the profile keeps
  // its byte scale, so stored values stay valid either way.
  let savedOps
  const pageForm = {
    state: { status: 'ready', value: { ...READY_CONFIG, reviewRecordMaxBytes: 52428800 }, base: undefined, user: undefined, revision: 8, writable: true },
    mutate: async (ops) => { savedOps = ops; return true },
  }
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: pageForm })
  try {
    const inputs = [...globalThis.document.querySelectorAll('input[type="number"]')]
    const sizeInput = inputs.find(el => el.value === '50')
    assert.ok(sizeInput, '52428800 bytes render as 50 in the auto-picked unit')
    const sizeRow = sizeInput.closest('.dshst-sizeRow')
    assert.ok(sizeRow, 'the size field groups the number with its unit')
    const unitSelect = sizeRow.querySelector('select')
    assert.ok(unitSelect, 'the unit dropdown renders beside the number')
    assert.equal(unitSelect.value, 'MB', 'a whole-MB value reads as MB')

    const setNativeValue = (el, value) => {
      // `__reactProps$` is refreshed by React on every commit, so the handler
      // read here is the current render's; the `__reactFiber$` mirror can
      // trail behind after React swaps its current/alternate pair.
      const propsKey = Object.keys(el).find(key => key.startsWith('__reactProps$'))
      const onChange = propsKey !== undefined ? el[propsKey]?.onChange : undefined
      assert.ok(onChange, 'the control carries a React onChange handler')
      onChange({ target: { value } })
    }
    setNativeValue(unitSelect, 'GB')
    await settle(50)
    assert.equal(sizeInput.value, '0.048828125', 'switching to GB converts the stored bytes')
    const saveBefore = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(saveBefore, 'save button rendered')
    assert.ok(saveBefore.disabled, 'picking a unit alone stores nothing new, so save stays disabled')

    setNativeValue(sizeInput, '2')
    await settle(50)

    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const save = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(save, 'save button still rendered')
    assert.ok(!save.disabled, 'editing the number marks the form dirty')
    click(save)
    await settle(300)

    const op = savedOps?.find(op => op.path?.[0] === 'reviewRecordMaxBytes')
    assert.ok(op, 'the save writes the size field')
    assert.equal(op.value, 2147483648, '2 GB are stored as 2147483648 bytes')
  } finally {
    await mounted.unmount()
  }
})

test('the size unit dropdown defaults to MB', async () => {
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: makePageForm(READY_CONFIG) })
  try {
    const sizeInput = [...globalThis.document.querySelectorAll('input[type="number"]')].find(el => el.value === '0')
    assert.ok(sizeInput, 'the unset byte cap renders as 0')
    const unitSelect = sizeInput.closest('.dshst-sizeRow')?.querySelector('select')
    assert.ok(unitSelect, 'the unit dropdown is rendered')
    assert.equal(unitSelect.value, 'MB', 'the dropdown defaults to MB when nothing is stored')
  } finally {
    await mounted.unmount()
  }
})

test('the trail visibility switches sit behind the record switch with their gate', async () => {
  // 显示会话界面审核轨迹UI sits right after 删除审核记录, and its 只在插件启用
  // 时显示 sub-switch hangs below it: the sub is only meaningful while the
  // trail UI is shown, so it disables with it.
  const mounted = await mount(300, 'plugins.row.config', { view: 'page', form: makePageForm(READY_CONFIG) })
  try {
    const fields = [...globalThis.document.querySelectorAll('.dshst-field')]
    const byLabel = (label) => fields.find(f => f.querySelector('label')?.textContent === label)
    const recordField = byLabel('删除审核记录')
    const trailField = byLabel('显示会话界面审核轨迹UI')
    const subField = byLabel('只在插件启用时显示')
    assert.ok(recordField && trailField && subField, 'all three switches render with their labels')
    assert.ok(
      fields.indexOf(recordField) < fields.indexOf(trailField) && fields.indexOf(trailField) < fields.indexOf(subField),
      'the trail switch follows the record switch and the sub-switch follows the trail',
    )
    assert.ok(subField.classList.contains('dshst-fieldSub'), 'the sub-switch is visually nested')

    const switchOf = (field) => field.querySelector('button[role="switch"]')
    assert.equal(switchOf(trailField).getAttribute('aria-checked'), 'true', 'the trail UI shows by default')
    assert.equal(switchOf(subField).getAttribute('aria-checked'), 'true', 'the enable gate is on by default')

    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    click(switchOf(trailField))
    await settle(50)
    assert.equal(switchOf(trailField).getAttribute('aria-checked'), 'false', 'the trail switch toggles')
    assert.ok(switchOf(subField).disabled, 'the sub-switch disables while the trail UI is off')
  } finally {
    await mounted.unmount()
  }
})

test('the review view registration follows the trail switch and the enable gate', async () => {
  // Three states on one live form: the trail switch hides the view whatever
  // else says; with the trail shown, the "only while enabled" gate hides it
  // while the plugin is disabled — and switching that gate off keeps the view
  // up even then.
  const form = makeConfigForm({ enabled: true, showReviewTrail: true, reviewTrailOnlyWhenEnabled: true })
  const mounted = await mount(200, 'plugins.row.config', { view: 'page', form: makePageForm(READY_CONFIG) }, form)
  try {
    const hasView = () => mounted.live.some(entry => entry.slot === 'conversation.view')
    assert.ok(hasView(), 'the view registers by default')

    await form.set('showReviewTrail', false)
    assert.ok(!hasView(), 'the trail switch hides the view')

    await form.set('showReviewTrail', true)
    assert.ok(hasView(), 'the trail switch brings the view back')

    await form.set('enabled', false)
    assert.ok(!hasView(), 'by default the view also hides while the plugin is disabled')

    await form.set('reviewTrailOnlyWhenEnabled', false)
    assert.ok(hasView(), 'the gate off keeps the view even while the plugin is disabled')

    await form.set('showReviewTrail', false)
    assert.ok(!hasView(), 'the trail switch still wins over the gate')
  } finally {
    await mounted.unmount()
  }
})

test('the session settings tab carries the stats manager and the head save row', async () => {
  // The session settings tab is the plugin page's card minus its own chrome:
  // the same stats manager renders below the editor, and the save/discard row
  // portals into the head row beside the tabs instead of a footer card.
  const form = makeConfigForm({ enabled: true })
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form,
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records: [], hasMore: false }),
    clearRecords: async () => {},
    stats: {
      fetchStats: async () => ({ s1: { total: 3, approved: 2, denied: 1, errorDenied: 0 } }),
      fetchReviewSummary: async () => [{ sessionId: 's1', count: 2, latest: Date.now() }],
    },
  })
  try {
    // Switch to the settings tab.
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const settingsTab = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '设置')
    assert.ok(settingsTab, 'the settings sub-tab is rendered')
    click(settingsTab)
    await settle(150)

    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /审批统计与审核记录/, 'the stats manager renders in the session settings tab')
    assert.match(html, /s1/, 'the session row is listed')
    assert.match(html, /<b>3<\/b>/, 'the tally count shows')

    // The save/discard row lives in the head, not a second footer card.
    const head = globalThis.document.querySelector('.dshst-viewHead')
    assert.ok(head, 'the head row is rendered')
    const headText = head.textContent ?? ''
    assert.match(headText, /保存/, 'save sits in the head row')
    assert.match(headText, /放弃/, 'discard sits in the head row')
    const body = globalThis.document.querySelector('.dshst-viewBody')
    assert.ok(body, 'the body is rendered')
    assert.equal(head.querySelectorAll('button.dshst-save').length, 1, 'exactly one save button, in the head')
    assert.equal(head.querySelectorAll('button.dshst-discard').length, 1, 'exactly one discard button, in the head')
    // The editor's own action row is portaled away: the only dshst-footer in
    // the view is the head's. The body's remaining discard-classed buttons
    // belong to the managers: three stats clears (per-row 清理 plus the two
    // batch buttons) and the criteria card's 撤销编辑 + 恢复默认.
    assert.equal(globalThis.document.querySelectorAll('.dshst-view .dshst-footer').length, 1, 'the editor action row exists once, portaled into the head')
    assert.equal(globalThis.document.querySelectorAll('.dshst-view .dshst-footer button.dshst-save').length, 1, 'the portaled row holds the save button')
    assert.equal(body.querySelectorAll('button.dshst-discard').length, 5, 'the managers keep their own clear/restore buttons in the body')

    // The head save writes through the live config form.
    const trailSwitch = [...head.querySelectorAll('button[role="switch"]')]
    assert.equal(trailSwitch.length, 0, 'the head row holds no settings switches')
    const save = [...head.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(save, 'the head save button is clickable')
    assert.ok(save.disabled, 'an unedited form keeps save disabled')

    // Dirty the editor through its own switch, then the head save enables.
    const switchButtons = [...(body ?? globalThis.document).querySelectorAll('button[role="switch"]')]
    const enableSwitch = switchButtons[0]
    assert.ok(enableSwitch, 'the editor switches render in the body')
    click(enableSwitch)
    await settle(50)
    const saveDirty = [...head.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(saveDirty && !saveDirty.disabled, 'an edit enables the head save')
    click(saveDirty)
    await settle(150)
    assert.equal(form.getSnapshot().value.enabled, false, 'the head save wrote the edit through the form')
  } finally {
    await mounted.unmount()
  }
})

test('a failed record offers a debug details view of the request and answer', async () => {
  // 错误条目不直接铺开全部内容：一个「查看详情」按钮展开请求与回复，正常条目没有该入口。
  const failedRecord = {
    id: 'r-bad', time: Date.now(), sessionId: 'sess-1', tool: 'bash',
    arguments: '{"command":"rm -rf /"}', approve: false, fallback: true,
    reason: '无法解析审批结果，回退人工审批', source: 'human', durationMs: 120,
    provider: 'ai', model: 'glm-5.3-flash',
    error: { provider: 'ai', model: 'glm-5.3-flash', temperature: 0, maxTokens: 4096, system: '你是工具调用安全审核器…', prompt: '请审查以下工具调用请求\n{"command":"rm -rf /"}', response: '', thinking: '用户要删库，需谨慎', failure: '输出不可解析' },
  }
  const makeProps = (records) => ({
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records, hasMore: false }),
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  const mounted = await mount(200, 'conversation.view', makeProps([failedRecord]))
  try {
    const card = globalThis.document.querySelector('.dshst-record')
    const details = card?.querySelector('.dshst-recordDebug')
    assert.ok(details, 'the failed record renders the details entry')
    const head = card?.querySelector('.dshst-recordHead')
    assert.match(head?.textContent ?? '', /ai glm-5\.3-flash/, 'the head names the provider and model that were used')
    const summary = details.querySelector('summary')
    assert.equal((summary?.textContent ?? '').trim(), '查看详情', 'the entry is a collapsed 查看详情 button')
    const blocks = [...details.querySelectorAll('.dshst-debugLabel')].map(l => (l.textContent ?? '').trim())
    assert.deepEqual(blocks, ['模型路由', '失败诊断', '系统策略', '请求内容', '思考过程'], 'empty sections stay hidden; the recorded blocks render in request order')
    const routePre = details.querySelector('.dshst-recordArgs')
    assert.match(routePre?.textContent ?? '', /provider: ai/, 'the route block names the provider')
    assert.match(routePre?.textContent ?? '', /model: glm-5\.3-flash/, 'the route block names the exact model')
    assert.match(routePre?.textContent ?? '', /maxTokens: 4096/, 'the route block carries the request parameters')
    const promptPre = [...details.querySelectorAll('.dshst-debugBlock')]
      .find(b => (b.querySelector('.dshst-debugLabel')?.textContent ?? '').trim() === '请求内容')
      ?.querySelector('.dshst-recordArgs')
    assert.match(promptPre?.textContent ?? '', /rm -rf/, 'the prompt block carries the full request')
  } finally {
    await mounted.unmount()
  }

  const okMounted = await mount(200, 'conversation.view', makeProps([{
    id: 'r-ok', time: Date.now(), sessionId: 'sess-1', tool: 'bash',
    arguments: '{"command":"ls"}', approve: true, fallback: false,
    reason: '安全', source: 'ai', durationMs: 9, provider: 'ai', model: 'glm-5.3-flash',
  }]))
  try {
    const card = globalThis.document.querySelector('.dshst-record')
    assert.equal(card?.querySelector('.dshst-recordDebug'), null, 'a settled record has no details entry')
    assert.match(card?.querySelector('.dshst-recordHead')?.textContent ?? '', /ai glm-5\.3-flash/, 'a settled AI record shows the route too')
  } finally {
    await okMounted.unmount()
  }
})

test('the model settings become linked dropdowns with an inherit default', async () => {
  // provider 下拉列出平台目录里的 provider；选定后 model 下拉联动列出该 provider 的模型；
  // 两者的空值都是「继承会话」。目录不可用时回退自由文本输入。
  const form = makeConfigForm({ enabled: true })
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form,
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records: [], hasMore: false }),
    clearRecords: async () => {},
    fetchModelCatalog: async () => ({
      groups: [
        { id: 'ai', models: [{ id: 'glm-5.3-flash' }, { id: 'glm-4.7' }] },
        { id: 'deepseek', models: [{ id: 'deepseek-chat' }] },
      ],
    }),
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const settingsTab = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '设置')
    assert.ok(settingsTab, 'the settings sub-tab is rendered')
    click(settingsTab)
    await settle(150)

    const selects = [...globalThis.document.querySelectorAll('.dshst-view select')]
    const providerSelect = selects.find(s => [...s.options].some(o => o.value === 'deepseek'))
    assert.ok(providerSelect, 'the provider field renders as a select fed by the catalog')
    const providerValues = [...providerSelect.options].map(o => o.value)
    assert.deepEqual(providerValues, ['', 'ai', 'deepseek'], 'the inherit option comes first, then every provider')
    assert.equal(providerSelect.options[0].textContent, '继承会话', 'the empty value is labelled 继承会话')
    assert.equal(providerSelect.value, '', 'an empty stored provider shows 继承会话')

    // With the provider inherited the model inherits with it and is locked:
    // a disabled single-option select.
    const inheritModelSelect = [...globalThis.document.querySelectorAll('.dshst-view select')]
      .find(s => s.options.length === 1 && s.options[0].textContent === '继承会话')
    assert.ok(inheritModelSelect, 'with the provider inherited the model select offers only 继承会话')
    assert.ok(inheritModelSelect.disabled, 'the inherited model select is not editable')

    // Picking a provider links the model dropdown to that provider's models —
    // no 继承会话 option there (a session model is not from this provider's
    // namespace) — and auto-picks the provider's first model.
    providerSelect.value = 'ai'
    providerSelect.dispatchEvent(new globalThis.window.Event('change', { bubbles: true }))
    await settle(50)
    const modelSelect = [...globalThis.document.querySelectorAll('.dshst-view select')]
      .find(s => [...s.options].some(o => o.value === 'glm-5.3-flash'))
    assert.ok(modelSelect, 'picking a provider turns the model field into a select')
    assert.deepEqual(
      [...modelSelect.options].map(o => o.value),
      ['glm-5.3-flash', 'glm-4.7'],
      'the model dropdown lists exactly the selected provider’s models, no inherit option',
    )
    assert.equal(modelSelect.value, 'glm-5.3-flash', 'an empty stored model auto-picks the provider’s first model')

    // Back to 继承会话: the model clears and the pair inherits together.
    providerSelect.value = ''
    providerSelect.dispatchEvent(new globalThis.window.Event('change', { bubbles: true }))
    await settle(50)
    const backToInherit = [...globalThis.document.querySelectorAll('.dshst-view select')]
      .find(s => s.options.length === 1 && s.options[0].textContent === '继承会话')
    assert.ok(backToInherit, 'returning to 继承会话 restores the paired inherit select')
  } finally {
    await mounted.unmount()
  }

  // Catalog failure → both fields fall back to free-text inputs.
  const fallbackMounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records: [], hasMore: false }),
    clearRecords: async () => {},
    fetchModelCatalog: async () => { throw new Error('catalog unavailable') },
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const settingsTab = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '设置')
    click(settingsTab)
    await settle(150)
    const html = globalThis.document.getElementById('root').innerHTML
    const selects = [...globalThis.document.querySelectorAll('.dshst-view select')]
    assert.ok(!selects.some(s => [...s.options].some(o => o.textContent === '继承会话')), 'a failed catalog leaves no model dropdowns')
    assert.match(html, /留空 = 继承主代理的 provider/, 'the provider field fell back to its free-text input')
  } finally {
    await fallbackMounted.unmount()
  }
})

test('the trail head offers an export of the loaded records', async () => {
  // 导出 downloads the session's stored trail file straight from the host
  // route; with no records the button sits disabled.
  const makeProps = (records) => ({
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records, hasMore: false }),
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  const record = {
    id: 'r-9', time: Date.now(), sessionId: 'sess-1', tool: 'bash',
    arguments: '{"command":"ls"}', approve: true, fallback: false,
    reason: '安全', source: 'ai', durationMs: 9,
  }
  const mounted = await mount(200, 'conversation.view', makeProps([record]))
  try {
    const head = globalThis.document.querySelector('.dshst-viewHead')
    const exportBtn = [...head.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导出')
    assert.ok(exportBtn, 'the export button renders in the trail head beside the clear button')
    assert.ok(!exportBtn.disabled, 'records present → the export button is enabled')

    const downloads = []
    const originalClick = globalThis.window.HTMLAnchorElement.prototype.click
    // The client resolves the bare `URL` global (Node's, not the jsdom
    // window's), so the object-URL stub has to cover both.
    const urlOriginal = { create: globalThis.URL.createObjectURL, revoke: globalThis.URL.revokeObjectURL }
    globalThis.URL.createObjectURL = () => 'blob:stub'
    globalThis.URL.revokeObjectURL = () => {}
    globalThis.window.URL.createObjectURL = () => 'blob:stub'
    globalThis.window.URL.revokeObjectURL = () => {}
    globalThis.window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download) }
    exportBtn.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    await settle(50)
    globalThis.window.HTMLAnchorElement.prototype.click = originalClick
    globalThis.URL.createObjectURL = urlOriginal.create
    globalThis.URL.revokeObjectURL = urlOriginal.revoke
    assert.equal(downloads.length, 1, 'clicking export downloads one file')
    // The name comes from the host's content-disposition header — the raw
    // session id, never a client-side slice of it.
    assert.equal(downloads[0], 'dsh-safe-tool-review-sess-1.jsonl', 'the file carries the host-provided session name')
  } finally {
    await mounted.unmount()
  }

  const emptyMounted = await mount(200, 'conversation.view', makeProps([]))
  try {
    const head = globalThis.document.querySelector('.dshst-viewHead')
    const exportBtn = [...head.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导出')
    assert.ok(exportBtn && exportBtn.disabled, 'with no records the export button is disabled')
  } finally {
    await emptyMounted.unmount()
  }
})

test('the criteria card stays collapsed until opened, then loads, edits, and saves', async () => {
  // Collapsed by default: no bridge traffic until the user opens it. Opening
  // loads the stored criteria; saving posts the edited text; restore is
  // gated on the customized flag.
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: () => 0,
    fetchRecords: async () => ({ records: [], hasMore: false }),
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const settingsTab = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '设置')
    click(settingsTab)
    await settle(150)

    const details = [...globalThis.document.querySelectorAll('details')]
      .find(d => d.querySelector('summary')?.textContent === '审核标准')
    assert.ok(details, 'the criteria card renders as a collapsible card')
    assert.equal(details.open, false, 'the card is collapsed by default')
    const readsBefore = mounted.counter.urls.filter(u => u.endsWith('/criteria-read')).length
    assert.equal(readsBefore, 0, 'a closed card drives no bridge traffic')

    details.open = true
    details.dispatchEvent(new globalThis.window.Event('toggle', { bubbles: false }))
    await settle(150)

    const textarea = details.querySelector('textarea')
    assert.ok(textarea, 'the criteria text renders once opened')
    assert.match(textarea.value, /审核标准/, 'the stored criteria load into the textarea')
    assert.ok(textarea.className.includes('dshst-criteriaText'), 'the textarea carries the grown-editor class')

    // The actions row sits right under the editor with a live status note, so
    // the save affordance is discoverable without scrolling a fixed box.
    const noteBefore = details.querySelector('.dshst-note')
    assert.ok(noteBefore, 'the status note renders next to the buttons')
    assert.match(noteBefore.textContent ?? '', /与内置审核标准一致/, 'an unmodified pristine file reports as built-in')

    const setNativeValue = (el, value) => {
      const fiberKey = Object.keys(el).find(key => key.startsWith('__reactFiber$'))
      const onChange = fiberKey !== undefined ? el[fiberKey]?.memoizedProps?.onChange : undefined
      assert.ok(onChange, 'the textarea carries a React onChange handler')
      onChange({ target: { value } })
    }
    textarea.value = '# 新标准\n\n仅允许只读命令。'
    setNativeValue(textarea, textarea.value)
    await settle(50)
    const save = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(save && !save.disabled, 'an edit enables the save button')
    assert.ok(save.title && save.title.length > 0, 'the save button explains itself via its title')
    const noteDirty = details.querySelector('.dshst-note')
    assert.match(noteDirty.textContent ?? '', /有未保存的修改/, 'an edit flips the status note')

    // 撤销编辑 reverts the unsaved edits to the stored content; 恢复默认 only
    // FILLS the editor with the built-in default — nothing hits the write
    // route until 保存, so no single click can lose a customized file.
    const undo = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '撤销编辑')
    const restore = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '恢复默认')
    assert.ok(undo && !undo.disabled, 'an edit enables the undo button')
    assert.ok(restore && !restore.disabled, 'an edit enables the fill-default button')
    click(undo)
    await settle(50)
    assert.match(textarea.value, /保持最小权限/, 'undo restores the stored content')
    const saveAfterUndo = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    assert.ok(saveAfterUndo.disabled, 'after undo the save button sits back down')
    setNativeValue(textarea, '# 新标准\n\n仅允许只读命令。')
    await settle(50)
    click(restore)
    await settle(50)
    assert.match(textarea.value, /保持最小权限/, 'fill-default puts the built-in criteria into the editor')
    assert.ok(mounted.counter.urls.every(u => !u.endsWith('/criteria-reset')), 'no direct-reset route exists anymore')
    const writesBefore = mounted.counter.urls.filter(u => u.endsWith('/criteria-write')).length
    assert.equal(writesBefore, 0, 'restoring and undoing never write the file')

    textarea.value = '# 新标准\n\n仅允许只读命令。'
    setNativeValue(textarea, textarea.value)
    await settle(50)
    const saveFresh = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')
    click(saveFresh)
    await settle(200)
    assert.equal(mounted.counter.urls.filter(u => u.endsWith('/criteria-write')).length, writesBefore + 1, 'saving posts to the write route')
    const writeBody = JSON.parse(mounted.counter.bodies.find(b => b.route === '/criteria-write')?.body ?? '{}')
    assert.equal(writeBody.content, '# 新标准\n\n仅允许只读命令。', 'the write carries the edited text')
    // The save finished: the button leaves 保存中 and sits down (the editor
    // matches the re-read stored content), instead of spinning forever.
    const saveDone = [...details.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存' || (b.textContent ?? '').trim() === '保存中')
    assert.ok(saveDone, 'the save button is still in the card')
    assert.equal((saveDone?.textContent ?? '').trim(), '保存', 'a finished save leaves the 保存中 state')
    assert.ok(saveDone?.disabled, 'with the editor matching the stored content the save button sits down')
  } finally {
    await mounted.unmount()
  }
})

test('a tally write refreshes once, a foreign settings write does not, and idle costs nothing', async () => {
  // 0.1.x refreshed on the platform's forwarded `settings/document-updated`
  // filtered by namespace. The plugin's tallies now live in its own entry
  // document, so the filter is the entry id — the trigger, the frequency and
  // the latency are the ones the 0.1.x stats namespace produced.
  const mounted = await mount(300, 'conversation.session.header.actions', { t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    refreshStats: () => {},
    useApprovalStats: (selector) => selector(React.useSyncExternalStore(
      (cb) => React.__testStore.subscribe(cb),
      () => React.__testStore.getSnapshot(),
    )),
  })
  try {
    const afterMount = mounted.counter.urls.length
    assert.ok(afterMount >= 1, 'the store is seeded once on mount')

    // Idle window: nothing may drive traffic.
    await new Promise(r => setTimeout(r, 1200))
    assert.equal(mounted.counter.urls.length, afterMount, 'no requests while idle')

    // A write to ANOTHER entry's document must not refresh the tallies.
    mounted.emitForwarded('settings/document-updated', 'some-other-plugin', 3)
    await new Promise(r => setTimeout(r, 100))
    assert.equal(mounted.counter.urls.length, afterMount, 'a foreign namespace is ignored')

    // A write to this plugin's own document refreshes exactly once, at once.
    mounted.emitForwarded('settings/document-updated', 'dsh-safe-tool', 4)
    await new Promise(r => setTimeout(r, 100))
    assert.equal(mounted.counter.urls.length, afterMount + 1, 'one tally write costs exactly one read, immediately')

    // Repeated writes each cost one read — no coalescing window (0.1.x had none).
    mounted.emitForwarded('settings/document-updated', 'dsh-safe-tool', 5)
    mounted.emitForwarded('settings/document-updated', 'dsh-safe-tool', 6)
    await new Promise(r => setTimeout(r, 100))
    assert.equal(mounted.counter.urls.length, afterMount + 3, 'each write refreshes')
  } finally {
    await mounted.unmount()
  }
})

test('settings card renders its fields and a summary for real', async () => {
  const page = await mount(200, 'plugins.row.config', { view: 'page', form: makePageForm(READY_CONFIG) })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /启用审批插件/)
    assert.match(html, /拦截模式/)
    assert.match(html, /审批统计存储/)
  } finally {
    await page.unmount()
  }

  const summary = await mount(50, 'plugins.row.config', { view: 'summary', form: makePageForm(READY_CONFIG) })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /AI 模型审查/)
  } finally {
    await summary.unmount()
  }
})

test('header button renders, toggles the enable switch, and does not storm', async () => {
  const statsStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore({ loading: true, sessions: {} })
  const form = makeConfigForm({ enabled: true })

  // The renderer binds `hooks` into `use<Name>`; emulate that binding.
  const boundProps = { t: translateZh,
    sessionId: 'sess-1',
    form,
    refreshStats: () => { void globalThis.fetch('/api/dsh-safe-tool-settings/stats-list', { method: 'POST' }) },
    useApprovalStats: (selector) => {
      const snapshot = React.useSyncExternalStore(
        (cb) => statsStore.subscribe(cb),
        () => statsStore.getSnapshot(),
      )
      return selector(snapshot)
    },
  }
  const mounted = await mount(800, 'conversation.session.header.actions', boundProps)
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /审批统计/)

    // Toggle the switch through the real DOM.
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const chip = globalThis.document.querySelector('button')
    click(chip)
    await settle(20)
    // dsh 0.2.2-rc.1 regression: the header title cluster clips overflow
    // (`overflow: clip` + `container-type`), so the popover MUST portal to
    // document.body — inside the mount root it would be clipped shut.
    const panel = globalThis.document.querySelector('[role="dialog"]')
    assert.ok(panel, 'open popover rendered as a dialog')
    assert.ok(
      !globalThis.document.getElementById('root').contains(panel),
      'popover must portal outside the clipped header cluster (document.body, not the slot root)',
    )
    const toggle = [...globalThis.document.querySelectorAll('button')].find(b => /已启用|已禁用/.test(b.textContent ?? ''))
    assert.ok(toggle, 'enable toggle present in the popover')
    click(toggle)
    await settle(50)
    assert.equal(form.getSnapshot().value.enabled, false, 'toggle wrote through the config form')

    assert.ok(
      mounted.counter.urls.length <= 6,
      `header button must not storm, got ${mounted.counter.urls.length} requests`,
    )
  } finally {
    await mounted.unmount()
  }
})

test('the settings editor renders collapsible groups with only the first expanded', async () => {
  const mounted = await mount(300, 'plugins.row.config', { view: 'summary' })
  try {
    await mounted.render({ view: 'page', form: makePageForm(READY_CONFIG) })
    // Scoped to the editor's groups wrapper: the criteria card below it is
    // also a dshst-group details element and must not count into these.
    const groups = [...globalThis.document.querySelectorAll('.dshst-groups > details.dshst-group')]
    assert.equal(groups.length, 5, 'the editor renders five functional groups')
    for (const group of groups) {
      const header = group.querySelector('summary.dshst-groupHeader')
      assert.ok(header, 'every group carries a clickable header')
      assert.ok(header.textContent.trim().length > 0, 'every header carries a title')
    }
    assert.equal(groups[0].hasAttribute('open'), true, 'the main-switch group starts expanded')
    assert.equal(
      groups.slice(1).every(group => !group.hasAttribute('open')),
      true,
      'the remaining groups start collapsed',
    )
  } finally {
    await mounted.unmount()
  }
})

test('the row summary costs no bridge traffic and mirrors the editor\'s unsaved marker', async () => {
  // The page mounts this card twice for one row: `view:'summary'` for the row
  // line and `view:'page'` for the editor. The summary is static text, so it must
  // not fetch anything — and the 0.1.x "未保存" marker has to reach it, which only
  // works because both instances read one shared flag.
  const mounted = await mount(
    300,
    'plugins.row.config',
    { view: 'summary' },
  )
  try {
    // `apply` seeds the header store once; the summary mount itself must add
    // nothing — the tallies are read by the editor, not by the summary.
    assert.ok(
      mounted.counter.urls.length <= 1,
      `the summary mount adds no bridge traffic beyond the startup seed (got ${mounted.counter.urls.length})`,
    )

    // The editor instance mounts, loads once, and the user edits a field.
    const unmountEditor = await mounted.render({ view: 'page', form: makePageForm(READY_CONFIG) })
    const afterEditor = mounted.counter.urls.length
    assert.ok(afterEditor >= 2, 'the editor loads the tallies')

    const editorDoc = globalThis.document
    // The settings editor is a stack of collapsible groups; the enable switch
    // lives in the first group, not in a flat card.
    const enableToggle = [...editorDoc.querySelectorAll('button[role="switch"]')][0]
    assert.ok(enableToggle, 'the editor rendered its enable switch')
    enableToggle.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    await settle(150)

    // The summary instance now shows the unsaved marker, without new traffic.
    const summaryText = globalThis.document.body.textContent
    assert.match(summaryText, /未保存/, 'the row summary mirrors the unsaved state')
    assert.equal(mounted.counter.urls.length, afterEditor, 'the marker costs no request')

    await unmountEditor()
  } finally {
    await mounted.unmount()
  }
})

test('a carrier that cannot forward events still gets the card and the header button', async () => {
  // `ctx.remote.$on` throws when the carrier has no interactive approval
  // (`forwarded events require interactions=answer`). That must not abort the
  // rest of the client half.
  const teardownDom = installDom()
  const modExports = loadClientModule()
  const live = []
  const fakeCtx = {
    slots: {
      inject: (slot, cb) => {
        live.push({ slot, cb })
        return () => {}
      },
      register: (spec, component) => ({ spec, component }),
    },
    locale: sharedLocale,
    configForms: { get: () => makeConfigForm() },
    remote: {
      $on() {
        throw new Error('client api: forwarded events require interactions=answer')
      },
    },
    logger: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
    effect: (fn) => fn(),
  }
  try {
    modExports.apply(fakeCtx)
    const slots = live.map(entry => entry.slot).sort()
    assert.deepEqual(slots, [
      'conversation.session.header.actions',
      'conversation.view',
      'plugins.row.config',
      'plugins.tab',
    ], 'every slot still registers when forwarded events are unavailable')
  } finally {
    teardownDom()
  }
})

test('the review view renders the trail, refreshes on a review, and clears it', async () => {
  // The trail is the plugin's own data; it refreshes on the same pushed
  // trigger the tallies use (the host raises a document update for this entry
  // after every settled review), never on a poll.
  const revisionStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore(0)
  const record = {
    id: 'r-1',
    time: Date.now(),
    sessionId: 'sess-1',
    tool: 'bash',
    arguments: '{"command":"ls -la"}',
    approve: true,
    fallback: false,
    reason: '安全',
    source: 'ai',
    durationMs: 12,
  }
  let fetches = 0
  let cleared = 0
  const boundProps = {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: (selector) => {
      const snapshot = React.useSyncExternalStore(
        (cb) => revisionStore.subscribe(cb),
        () => revisionStore.getSnapshot(),
      )
      return selector(snapshot)
    },
    fetchRecords: async () => { fetches += 1; return { records: [record], hasMore: false } },
    clearRecords: async () => { cleared += 1 },
    stats: { fetchStats: async () => ({ s1: { total: 1, approved: 1, denied: 0, errorDenied: 0 } }), fetchReviewSummary: async () => [] },
  }
  const mounted = await mount(200, 'conversation.view', boundProps)
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /审核轨迹/)
    assert.match(html, /bash/)
    assert.match(html, /安全/)
    assert.match(html, /1 审核记录/, 'the head summary reports the loaded count')
    assert.doesNotMatch(html, /本会话暂无审核记录/, 'the "none yet" copy never shows while records exist')
    assert.equal(fetches, 1, 'the trail is read once on mount')

    // A settled review raises the document update → the trail reads again.
    revisionStore.set(1)
    await settle(150)
    assert.equal(fetches, 2, 'one review costs exactly one read')

    // The clear button asks the Host to drop the records.
    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const clear = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '清空记录与计数')
    assert.ok(clear, 'the clear button is rendered')
    click(clear)
    await settle(150)
    assert.equal(cleared, 1, 'clearing reaches the Host once')
  } finally {
    await mounted.unmount()
  }
})

test('the review view names the switch when records are not being kept', async () => {
  // An empty trail has two causes: nothing reviewed yet, or the record switch
  // deleting every review. The switch state lives in the same config form the
  // settings tab edits, so the empty state reads it and points at the switch
  // instead of claiming there are no records.
  const revisionStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore(0)
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true, deleteReviewRecords: true }),
    useReviewRevision: (selector) => {
      const snapshot = React.useSyncExternalStore(
        (cb) => revisionStore.subscribe(cb),
        () => revisionStore.getSnapshot(),
      )
      return selector(snapshot)
    },
    fetchRecords: async () => ({ records: [], hasMore: false }),
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /审批记录未开启/, 'the off state is named')
    assert.match(html, /删除审核记录/, 'the switch path is given')
    assert.doesNotMatch(html, /本会话暂无审核记录/, 'the "none yet" copy is not shown while off')
  } finally {
    await mounted.unmount()
  }
})

test('the review view shows the full date and time to the second', async () => {
  // A trail entry must be locatable in time: date plus hours/minutes/seconds.
  const revisionStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore(0)
  // 2026-12-19 08:09:05 local time, wherever the test runs.
  const base = new Date(2026, 11, 19, 8, 9, 5).getTime()
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true, deleteReviewRecords: false }),
    useReviewRevision: (selector) => {
      const snapshot = React.useSyncExternalStore(
        (cb) => revisionStore.subscribe(cb),
        () => revisionStore.getSnapshot(),
      )
      return selector(snapshot)
    },
    fetchRecords: async () => ({
      records: [{
        id: 'r-1',
        time: base,
        sessionId: 'sess-1',
        tool: 'bash',
        arguments: '{}',
        approve: true,
        fallback: false,
        reason: '安全',
        source: 'ai',
        durationMs: 12,
      }],
      hasMore: false,
    }),
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /2026-12-19 08:09:05/, 'the timestamp carries the date and seconds')
  } finally {
    await mounted.unmount()
  }
})

test('the trail loads the latest page first and pages older records on scroll', async () => {
  // The 20-per-page load is the defensive bound on both ends: the trail file
  // itself may be unbounded, so neither the browser nor the host ever carries
  // it whole. The trail is newest first, so reaching the scroll body's bottom
  // pages the older records in, and paging stops when nothing older is
  // stored; the scroll container reserves the floating composer's live band
  // (the official view contract publishes --dsh-composer-height).
  const revisionStore = nodeRequire('@deepseek-ai/dsh-client-store').createSnapshotStore(0)
  const records = Array.from({ length: 25 }, (_, index) => ({
    id: `r-${index + 1}`,
    time: Date.now() + index,
    sessionId: 'sess-1',
    tool: `tool-${index + 1}`,
    arguments: '{}',
    approve: true,
    fallback: false,
    reason: `原因 ${index + 1}`,
    source: 'ai',
    durationMs: 12,
  }))
  let pageCalls = 0
  const mounted = await mount(200, 'conversation.view', {
    t: translateZh,
    sessionId: 'sess-1',
    form: makeConfigForm({ enabled: true }),
    useReviewRevision: (selector) => {
      const snapshot = React.useSyncExternalStore(
        (cb) => revisionStore.subscribe(cb),
        () => revisionStore.getSnapshot(),
      )
      return selector(snapshot)
    },
    fetchRecords: async (_sessionId, page) => {
      pageCalls += 1
      // The bridge answers newest first: the first page carries the newest 20
      // in reverse-chronological order, the cursor pages further back.
      if (page?.beforeId === undefined) return { records: records.slice(5).reverse(), hasMore: true }
      const cut = records.findIndex(record => record.id === page.beforeId)
      return { records: records.slice(0, cut).slice(-20).reverse(), hasMore: false }
    },
    clearRecords: async () => {},
    stats: { fetchStats: async () => ({}), fetchReviewSummary: async () => [] },
  })
  try {
    assert.equal(globalThis.document.querySelectorAll('.dshst-record').length, 20, 'the first load carries the newest 20')
    let html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /20 审核记录/, 'the head summary reports the loaded page size')
    assert.match(html, />tool-25</, 'the newest record leads the trail')
    assert.match(html, />tool-6</, 'the page reaches back to the 20th record')
    assert.doesNotMatch(html, />tool-5</, 'older records wait behind the cursor')
    const styles = [...globalThis.document.querySelectorAll('style')].map(s => s.textContent ?? '').join('')
    // The composer band is reserved on the SHELL (the official overlay-root
    // placement, as the reference trajectory/stats views do), not inside the
    // scroller: the shell must stay height-bounded for the body to scroll.
    assert.match(
      styles,
      /dshst-view\{[^}]*height:100%[^}]*padding:8px 16px calc\(var\(--dsh-composer-height/,
      'the overlay shell is height-bounded and reserves the floating composer band',
    )
    // Scroller children must not flex-shrink: a shrunken child reports a
    // small scrollHeight and the overflow never becomes scrollable.
    assert.match(
      styles,
      /dshst-viewBody>\*\{flex:none\}/,
      'the scroll body lays its children out at natural height',
    )

    // Reaching the bottom pages the older records in.
    const body = globalThis.document.querySelector('.dshst-viewBody')
    assert.ok(body, 'the scroll body is rendered')
    const dispatchScroll = () => body.dispatchEvent(new globalThis.window.Event('scroll'))
    dispatchScroll()
    await settle(150)
    assert.equal(globalThis.document.querySelectorAll('.dshst-record').length, 25, 'scrolling loads the stored older records')
    html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /25 审核记录/, 'the summary grows with the loaded window')
    assert.match(html, />tool-1</, 'the oldest record joins the trail')

    // Nothing older is stored: further scrolling costs nothing.
    const callsAfterPage = pageCalls
    dispatchScroll()
    await settle(150)
    assert.equal(pageCalls, callsAfterPage, 'paging stops when no older record is stored')
  } finally {
    await mounted.unmount()
  }
})

test('the update tab converts a copy the host cannot update into one it can', async () => {
  // The host only updates Git copies installed from a pinned commit — that is
  // the host's rule, so the plugin carries the pinning itself: the tab removes
  // the copy the host cannot replace and opens the page's install dialog for
  // the same version, pinned to a full commit.
  const removed = []
  const installed = []
  const version = {
    version: '0.3.0-rc.2',
    commit: 'b'.repeat(40),
    spec: `github:GoshawkGGGG/dsh-safe-tool#${'b'.repeat(40)}`,
  }
  const mounted = await mount(200, 'plugins.tab', {
    t: translateZh,
    install: (target) => installed.push(target),
    update: () => {},
    openPackage: () => {},
    openPage: () => {},
    closePage: () => {},
    page: undefined,
    listBundles: async () => [{
      name: 'dsh-safe-tool',
      version: '0.3.0-rc.2',
      installed: true,
      update: undefined,
      source: 'github:GoshawkGGGG/dsh-safe-tool',
    }],
    fetchGitVersions: async () => [version],
    removeBundle: async (name) => { removed.push(name); return { ok: true } },
  })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /转为可更新的 git 安装/)
    assert.match(html, /无法被官方更新替换/)

    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const button = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '转为可更新的 git 安装')
    assert.ok(button, 'the conversion button is rendered')
    click(button)
    await settle(200)

    assert.deepEqual(removed, ['dsh-safe-tool'], 'the old copy is removed first')
    assert.equal(installed.length, 1, 'the page install dialog is opened once')
    assert.equal(installed[0].spec, version.spec, 'the install spec pins a full commit')
    assert.equal(installed[0].version, '0.3.0-rc.2')
  } finally {
    await mounted.unmount()
  }
})

test('the update tab updates a copy the host already lists as git-updatable', async () => {
  const updates = []
  const version = {
    version: '0.4.0',
    commit: 'c'.repeat(40),
    spec: `github:GoshawkGGGG/dsh-safe-tool#${'c'.repeat(40)}`,
  }
  const mounted = await mount(200, 'plugins.tab', {
    t: translateZh,
    install: () => {},
    update: (target) => updates.push(target),
    openPackage: () => {},
    openPage: () => {},
    closePage: () => {},
    page: undefined,
    listBundles: async () => [{
      name: 'dsh-safe-tool',
      version: '0.3.0-rc.2',
      installed: true,
      update: 'git',
      source: `github:GoshawkGGGG/dsh-safe-tool#${'a'.repeat(40)}`,
    }],
    fetchGitVersions: async () => [version],
    removeBundle: async () => ({ ok: true }),
  })
  try {
    const html = globalThis.document.getElementById('root').innerHTML
    assert.match(html, /0\.4\.0/)
    assert.doesNotMatch(html, /转为可更新的 git 安装/, 'an updatable copy needs no conversion')

    const click = (el) => el.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }))
    const button = [...globalThis.document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '更新到此版本')
    assert.ok(button, 'the update button is rendered')
    click(button)
    await settle(150)

    assert.equal(updates.length, 1)
    assert.equal(updates[0].packageName, 'dsh-safe-tool')
    assert.equal(updates[0].version, '0.4.0')
    assert.equal(updates[0].spec, version.spec)
  } finally {
    await mounted.unmount()
  }
})
