/**
 * Behavior tests for the BUILT dsh-safe-tool bundle (lib/index.js).
 *
 * The plugin is driven through a minimal in-memory Cordis-context fake, so
 * every wiring surface the plugin touches is exercised end to end:
 * tools/pre-execute waterfall, the plugin's own model request on `ctx.llm`,
 * structured / free-text / failed / truncated review outcomes, the
 * human-approval fallback, the tally storage, the plugin's own review-record
 * storage, the HTTP bridge routes and the session cleanup.
 *
 * Run: node --test test/
 * @module dsh-safe-tool/test
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireBuiltArtifact } from './helpers/preconditions.mjs'

const BUNDLE = new URL('../lib/index.js', import.meta.url).href
const BUNDLE_PATH = new URL('../lib/index.js', import.meta.url).pathname
requireBuiltArtifact(new URL('../lib/index.js', import.meta.url), 'lib/index.js')
requireBuiltArtifact(new URL('../lib/client.js', import.meta.url), 'lib/client.js')

// ─── Fakes ──────────────────────────────────────────────────────

/** Minimal fake of the cordis Context surface the plugin uses. */
class FakeCtx {
  constructor(services = {}) {
    this.services = new Map(Object.entries(services))
    this.handlers = new Map()
    this.effects = []
    this.injectCalls = []
    this.log = []
    // Real cordis exposes services BOTH as `ctx.get(name)` and as property
    // accessors (`ctx.llm`); the plugin uses both spellings.
    return new Proxy(this, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (target.services.has(prop)) return target.services.get(prop)
        return undefined
      },
    })
  }

  /**
   * The real cordis logging service: `ctx.logger` is callable to mint a named
   * logger, and every logger carries the four severity methods. Diagnostics
   * recorded here let a test assert what the plugin reported.
   */
  logger(name) {
    const record = (type) => (format, ...args) => {
      this.log.push({ name, type, format, args })
    }
    return { error: record('error'), warn: record('warn'), info: record('info'), debug: record('debug') }
  }

  get(name) {
    return this.services.get(name)
  }

  on(event, handler, opts) {
    if (!this.handlers.has(event)) this.handlers.set(event, [])
    this.handlers.get(event).push({ handler, opts })
    return () => {}
  }

  effect(execute, label) {
    const promise = Promise.resolve().then(execute).catch((error) => {
      this.log.push(`effect ${label} FAILED: ${error}`)
      return async () => {}
    })
    this.effects.push({ label, promise })
    return promise
  }

  inject(deps, cb) {
    this.injectCalls.push(deps)
    // Real cordis: a nested-inject scope exposes each injected service BOTH as
    // `scope.get(name)` and as a property (`scope.settings`), and the property
    // read is legal precisely because the name is in the inject list.
    const services = this.services
    const scoped = new Proxy(
      {
        get: (name) => services.get(name),
        effect: (e, l) => this.effect(e, l),
        // A cordis scope is a Context view: logger, events and lifecycle come
        // from the owning context, only the inject list is narrowed.
        logger: (name) => this.logger(name),
        on: (event, handler, opts) => this.on(event, handler, opts),
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop]
          return services.get(prop)
        },
      },
    )
    cb(scoped)
  }

  async settle() {
    await Promise.allSettled(this.effects.map(e => e.promise))
  }

  listeners(event) {
    return this.handlers.get(event) ?? []
  }
}

/**
 * Faithful stand-in for the host settings service (`SettingsForms`), reduced to
 * what the tallies use: a document per Loader entry id, a describe projection of
 * that document, and ordered path ops (`set` / `unset`) applied the way
 * `applyPathOp` applies them (plain-object traversal, `unset` deletes the key).
 *
 * Every accepted `mutate` is recorded, plus a `document-updated` notification so
 * tests can prove a write is what raises the platform event.
 */
class FakeSettings {
  constructor(initial = {}) {
    this.documents = new Map([['dsh-safe-tool', structuredClone(initial)]])
    this.mutations = []
    this.notifications = []
  }

  /** Apply one path op to a plain-object document. */
  static apply(document, op) {
    const edit = (input, path) => {
      const [head, ...rest] = path
      if (head === undefined) return op.op === 'set' ? structuredClone(op.value) : undefined
      const value = input ?? {}
      const result = (typeof value === 'object' && value !== null && !Array.isArray(value)) ? { ...value } : {}
      const child = edit(result[head], rest)
      if (child === undefined) delete result[head]
      else result[head] = child
      return result
    }
    return edit(document, op.path)
  }

  describe() {
    return [...this.documents.entries()].map(([ns, value]) => ({ ns, value: structuredClone(value) }))
  }

  async mutate(ns, ops, expectedRevision) {
    const document = this.documents.get(String(ns))
    if (document === undefined) throw new Error(`No configurable plugin entry "${String(ns)}"`)
    this.mutations.push({ ns: String(ns), ops: structuredClone(ops), expectedRevision })
    this.documents.set(String(ns), ops.reduce((doc, op) => FakeSettings.apply(doc, op), document))
    // SettingsForms.write ends by calling describe(), which is what raises the
    // forwarded event for a changed document.
    this.notifications.push(String(ns))
  }
}

class FakeWebServer {
  constructor() {
    this.routes = new Map()
  }

  register(route) {
    this.routes.set(route.path, route)
    return () => {}
  }

  async post(path, body) {
    const route = this.routes.get(path)
    if (route === undefined) throw new Error(`no route ${path}`)
    let ended
    const res = {
      code: undefined,
      body: undefined,
      writeHead(code, headers) { this.code = code },
      end(payload) { this.body = payload; ended() },
    }
    const promise = new Promise(resolve => { ended = resolve })
    const req = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      on(event, handler) {
        if (event === 'data') handler(Buffer.from(JSON.stringify(body ?? {})))
        if (event === 'end') setImmediate(handler)
      },
    }
    await route.handler(req, res)
    await promise
    return { code: res.code, json: JSON.parse(res.body) }
  }
}

/** An agent with a session whose route and history the plugin reads. */
function fakeAgent(id, cwd, extra = {}) {
  return {
    id,
    session: { id, header: { id, cwd } },
    options: { provider: 'ai', model: 'glm-5.3-flash' },
    model: { current: () => undefined },
    ...extra,
  }
}

/** The reviews the plugin stored for one session, read from its own storage. */
function readRecords(home, sessionId) {
  const dir = join(home, 'dsh-safe-tool', 'reviews')
  if (!existsSync(dir)) return []
  const file = readdirSync(dir).find(name => name.endsWith('.jsonl'))
  if (file === undefined) return []
  return readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line))
}

/**
 * Bootstrap one plugin instance in a temp DSH_HOME. Returns the ctx, the
 * recorded model requests, the fake web server, and the settings fake.
 */
async function bootstrap(t, { home, config: configOverrides = {} }) {
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  })

  const calls = {
    requests: [],
    approvalRequests: [],
    resolvedModels: [],
  }

  const settings = new FakeSettings()
  const webServer = new FakeWebServer()

  // The plugin's own model request. `llm.next` scripts the answer:
  // a string (a text answer), an object ({ text, finish }), 'hang' (a request
  // that never answers until the timeout aborts it), or 'throw'.
  const llm = {
    next: { text: '{"approve":true,"reason":"安全"}', finish: 'stop' },
    listProviders: () => [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'ai', name: 'AI' },
      { id: 'dup', name: 'Duplicate' },
      { id: 'dup2', name: 'Duplicate' },
    ],
    resolveModelInfo: async (provider, model) => {
      calls.resolvedModels.push({ provider, model })
      if (model === 'missing-model') throw new Error('unknown model')
      return { provider, id: model }
    },
    stream: (options) => {
      calls.requests.push(options)
      const answer = typeof llm.next === 'function' ? llm.next(options) : llm.next
      return (async function* () {
        if (answer === 'throw') throw new Error('the model transport failed')
        if (answer === 'hang') {
          await new Promise((resolve) => {
            const signal = options.signal
            if (signal?.aborted) resolve()
            else signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        const text = typeof answer === 'string' ? answer : (answer?.text ?? '')
        const finish = typeof answer === 'string' ? 'stop' : (answer?.finish ?? 'stop')
        if (text.length > 0) yield { type: 'text-delta', index: 0, text }
        if (finish === 'stop') {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (finish === 'max-tokens') {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield {
          type: 'finish',
          reason: { kind: finish, failure: { code: 'PROVIDER_ERROR', message: 'the provider refused the request' } },
        }
      })()
    },
  }

  const approval = {
    nextOutcome: 'rejected',
    request: async (req) => {
      calls.approvalRequests.push(req)
      return approval.nextOutcome
    },
  }

  const tools = {
    get: (name) => (name === 'bash' ? { description: 'Run commands in a bash shell' } : undefined),
    getAll: () => [{ name: 'bash' }, { name: 'write' }, { name: 'read' }],
  }

  const ctx = new FakeCtx({ settings, webServer, llm, approval, tools })
  ctx.settings = settings
  ctx.web = webServer
  ctx.llm = llm
  ctx.approval = approval

  const { apply } = await import(BUNDLE)
  const config = {
    enabled: true,
    provider: undefined,
    model: undefined,
    maxTokens: 2048,
    timeoutMs: 200,
    humanTimeoutMs: 100,
    filterMode: 'deny-list',
    tools: ['bash', 'write'],
    autoAllowPatterns: [],
    deleteReviewRecords: true,
    reviewRecordLimit: 500,
    reviewRecordMaxBytes: 0,
    reviewRecordRetention: 'on-session-delete',
    // The tallies field, as the plugin declares it.
    sessions: {},
  }
  apply(ctx, structuredClone({ ...config, ...configOverrides }))
  await ctx.settle()
  return { ctx, calls, config, settings, llm, approval, home }
}

/** Invoke the registered tools/pre-execute waterfall head. */
function preExecute(ctx, exec) {
  const [head] = ctx.listeners('tools/pre-execute')
  assert.ok(head, 'tools/pre-execute listener must be registered')
  return head.handler(exec, async () => ({ kind: 'allow' }))
}

function makeExec(agent, name = 'bash', args = { command: 'ls -la' }, callId = 'call-test-1') {
  return { name, arguments: args, agent, callId, signal: new AbortController().signal }
}

/** The tally the plugin wrote for one session. */
function tallyOf(settings, sessionId) {
  const row = settings.describe().find(entry => entry.ns === 'dsh-safe-tool')
  return row?.value?.sessions?.[sessionId]
}

// ─── Registration & config ──────────────────────────────────────

test('the shipped artifact loads with no node_modules present (deployment shape)', async (t) => {
  // The fatal defect this pins down: the bundle used to import a host package
  // (`@deepseek-ai/dsh-subagent`). A plugin installed under a profile has no
  // node_modules resolving host packages, so the import threw
  // ERR_MODULE_NOT_FOUND and the plugin could not load AT ALL — while every
  // in-repo test passed, because the repo has node_modules.
  const src = readFileSync(BUNDLE_PATH, 'utf8')

  // 1. Static guarantee: only Node builtins may remain as bare specifiers.
  const specifiers = [...src.matchAll(/from\s+"([^"]+)"/g)].map(match => match[1])
  const bare = specifiers.filter(specifier => !specifier.startsWith('node:') && !specifier.startsWith('.'))
  assert.deepEqual(bare, [], `the artifact must not import host packages, found: ${bare.join(', ')}`)

  // 2. Behavioural guarantee: import a copy from a directory with no node_modules.
  const dir = mkdtempSync(join(tmpdir(), 'dshst-deploy-'))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'lib', 'index.js'), src)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-safe-tool', type: 'module', main: 'lib/index.js' }))
  assert.equal(existsSync(join(dir, 'node_modules')), false, 'the copy deliberately has no node_modules')

  const loaded = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href)
  assert.equal(loaded.name, 'dsh-safe-tool')
  assert.equal(typeof loaded.apply, 'function')
  // webServer binds lazily through its own scoped inject, so headless/CI
  // profiles without a web server can mount the review path.
  assert.deepEqual([...loaded.inject], ['tools', 'llm', 'approval'])
  assert.ok(loaded.Config !== undefined, 'Config is exported')
})

test('bundle exports the host plugin form (apply/name/inject/Config)', async () => {
  const mod = await import(BUNDLE)
  assert.equal(mod.name, 'dsh-safe-tool')
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual([...mod.inject], ['tools', 'llm', 'approval'])
  assert.ok(mod.Config, 'Config schema exported')
})

test('apply registers pre-execute, session/disposed and the bridge routes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home })
  assert.ok(ctx.listeners('tools/pre-execute').length > 0)
  assert.ok(ctx.listeners('session/disposed').length > 0)
  assert.equal(ctx.listeners('agent/pre-step').length, 0, 'the subagent context filter is gone')
  for (const route of [
    '/api/dsh-safe-tool-settings/stats-list',
    '/api/dsh-safe-tool-settings/stats-clear',
    '/api/dsh-safe-tool-settings/reviews-list',
    '/api/dsh-safe-tool-settings/reviews-clear',
    '/api/dsh-safe-tool-settings/git-versions',
  ]) {
    assert.ok(ctx.web.routes.has(route), `bridge route ${route} registered`)
  }
})

test('criteria file is auto-created from docs/approval-criteria.md under $DSH_HOME', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  await bootstrap(t, { home })
  const criteria = join(home, 'dsh-safe-tool', 'approval-criteria.md')
  assert.ok(existsSync(criteria), 'the criteria file was created')
  assert.ok(readFileSync(criteria, 'utf8').trim().length > 0)
})

test('the plugin stores nothing outside its own directory', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const entries = readdirSync(home)
  assert.deepEqual(entries, ['dsh-safe-tool'], 'only the plugin directory holds plugin data')
  assert.ok(calls.requests.length === 1)
})

// ─── Interception ───────────────────────────────────────────────

test('disabled config passes every call through', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { enabled: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(result, { kind: 'allow' })
  assert.equal(calls.requests.length, 0, 'no model request is sent while the plugin is off')
})

test('tools outside the filter list pass through without review', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent, 'read', { path: 'a.txt' }))
  assert.deepEqual(result, { kind: 'allow' })
  assert.equal(calls.requests.length, 0)
})

test('autoAllowPatterns skip review', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { autoAllowPatterns: ['"command":"ls'] } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(result, { kind: 'allow' })
  assert.equal(calls.requests.length, 0)
})

// ─── The review request ─────────────────────────────────────────

test('the review is one model request on the session route, without tools', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo', {
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  })
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests.length, 1)
  const request = calls.requests[0]
  assert.equal(request.provider, 'deepseek')
  assert.equal(request.model, 'deepseek-chat')
  assert.equal(request.temperature, 0)
  assert.equal(request.maxTokens, 2048)
  assert.equal(request.tools, undefined, 'the reviewer may not call any tool')
  assert.equal(request.messages.length, 1)
  assert.equal(request.messages[0].role, 'user')
  assert.match(request.messages[0].content[0].text, /ls -la/)
  assert.match(request.system, /JSON/)
})

test('the session request header supplies the route when the agent has no selection', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.session.requestHeader = () => ({ config: { provider: 'ai', model: 'glm-5.3-flash' } })
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests[0].provider, 'ai')
  assert.equal(calls.requests[0].model, 'glm-5.3-flash')
})

test('the configured provider and model win over the session route', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { provider: 'deepseek', model: 'deepseek-reasoner' } })
  const agent = fakeAgent('sess-1', '/workspaces/demo', {
    model: { current: () => ({ provider: 'ai', model: 'glm-5.3-flash' }) },
  })
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests[0].provider, 'deepseek')
  assert.equal(calls.requests[0].model, 'deepseek-reasoner')
})

test('an incomplete route fails fast and never sends a request', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls, settings } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.options = {}
  agent.model = { current: () => undefined }
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /路由不完整/)
  assert.equal(calls.requests.length, 0)
  assert.equal(tallyOf(settings, 'sess-1').errorDenied, 1)
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].error?.provider, undefined)
  assert.equal(records[0].error?.model, undefined)
  assert.match(records[0].error?.failure ?? '', /路由不完整/, 'the route diagnostic is recorded for debugging')
})

test('the provider display name is rewritten to the runtime id', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { provider: 'DeepSeek', model: 'deepseek-chat' } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests[0].provider, 'deepseek')
})

test('an ambiguous provider display name fails fast naming the colliding ids', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { provider: 'Duplicate', model: 'x' } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /dup/)
  assert.equal(calls.requests.length, 0)
})

test('an unregistered provider fails fast with the id-or-name hint', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { provider: 'nope', model: 'x' } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /未注册/)
  assert.equal(calls.requests.length, 0)
})

test('an unknown model fails fast before the request', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { provider: 'deepseek', model: 'missing-model' } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /不存在模型/)
  assert.equal(calls.requests.length, 0)
})

// ─── Verdicts ───────────────────────────────────────────────────

test('an approve decision lets the call through and records the tally', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, settings } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(result, { kind: 'allow' })
  assert.deepEqual(tallyOf(settings, 'sess-1'), { total: 1, approved: 1, denied: 0, errorDenied: 0 })
})

test('a deny decision blocks the call with the model reason', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, settings } = await bootstrap(t, { home })
  llm.next = { text: '{"approve":false,"reason":"会删除数据"}', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /会删除数据/)
  assert.deepEqual(tallyOf(settings, 'sess-1'), { total: 1, approved: 0, denied: 1, errorDenied: 0 })
})

test('a fenced JSON answer is parsed (lenient path)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home })
  llm.next = { text: '这是我的判断：\n```json\n{"approve": true, "reason": "只读命令"}\n```', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(result, { kind: 'allow' })
})

test('a key-value answer is parsed (lenient path)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home })
  llm.next = { text: 'approve: false\nreason: 风险较高', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /风险较高/)
})

test('the last JSON object wins over an earlier one', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home })
  llm.next = { text: '{"approve": true}\n最终决定：{"approve": false, "reason": "越权"}', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /越权/)
})

test('an unparsable answer falls back to the human', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls, settings } = await bootstrap(t, { home })
  llm.next = { text: '我不知道', finish: 'stop' }
  approval.nextOutcome = 'allowed-once'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(result, { kind: 'allow' })
  assert.equal(calls.approvalRequests.length, 1)
  assert.deepEqual(tallyOf(settings, 'sess-1'), { total: 1, approved: 0, denied: 0, errorDenied: 1 })
})

test('a failed model request falls back to the human and is never cached as an AI denial', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls } = await bootstrap(t, { home })
  llm.next = 'throw'
  approval.nextOutcome = 'allowed-once'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const first = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(first, { kind: 'allow' })
  assert.equal(calls.approvalRequests.length, 1)
  // The human verdict is cached, so the retry asks nobody again.
  const second = await preExecute(ctx, makeExec(agent))
  assert.deepEqual(second, { kind: 'allow' })
  assert.equal(calls.approvalRequests.length, 1)
})

test('a model error finish falls back to the human with the diagnostic', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls } = await bootstrap(t, { home })
  llm.next = { text: '', finish: 'error' }
  approval.nextOutcome = 'rejected'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /审核服务异常/)
  assert.equal(calls.approvalRequests.length, 1)
})

test('a truncated answer names maxTokens rather than hiding behind a parse failure', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls } = await bootstrap(t, { home })
  llm.next = { text: '我还在思考', finish: 'max-tokens' }
  approval.nextOutcome = 'rejected'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /maxTokens=2048/)
  assert.equal(calls.approvalRequests.length, 1)
})

test('a review timeout denies outright and never asks the human', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls, settings } = await bootstrap(t, { home, config: { timeoutMs: 50 } })
  llm.next = 'hang'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  const result = await preExecute(ctx, makeExec(agent))
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /审核超时/)
  assert.equal(calls.approvalRequests.length, 0, 'a timeout is not a human question')
  assert.equal(tallyOf(settings, 'sess-1').denied, 1)
})

test('the human fallback carries the tool callId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, calls } = await bootstrap(t, { home })
  llm.next = { text: '不清楚', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent, 'bash', { command: 'ls' }, 'call-42'))
  assert.equal(calls.approvalRequests[0].callId, 'call-42')
})

// ─── Cache ──────────────────────────────────────────────────────

test('the 60s cache reuses a settled decision (one request for two calls)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests.length, 1)
})

test('a cached denial is labelled as an AI cache hit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home })
  llm.next = { text: '{"approve":false,"reason":"有风险"}', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const second = await preExecute(ctx, makeExec(agent))
  assert.equal(second.kind, 'deny')
  assert.match(second.reason, /\[AI审批缓存\]/)
})

test('a fallback verdict is never cached', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval, calls } = await bootstrap(t, { home })
  llm.next = { text: '不清楚', finish: 'stop' }
  approval.nextOutcome = 'unavailable'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  await preExecute(ctx, makeExec(agent))
  assert.equal(calls.requests.length, 2, 'the second call asks the model again')
  assert.equal(calls.approvalRequests.length, 2)
})

// ─── Review records ─────────────────────────────────────────────

test('no review record is written while the switch deletes records', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: true } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  assert.deepEqual(readRecords(home, 'sess-1'), [])
})

test('a review record is written while the switch keeps records', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  llm.next = { text: '{"approve":false,"reason":"会删除数据"}', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].tool, 'bash')
  assert.equal(records[0].approve, false)
  assert.equal(records[0].reason, '会删除数据')
  assert.equal(records[0].source, 'ai')
  assert.equal(records[0].sessionId, 'sess-1')
  assert.match(records[0].arguments, /ls -la/)
})

test('a human verdict is recorded with its own source', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  llm.next = { text: '不清楚', finish: 'stop' }
  approval.nextOutcome = 'allowed-once'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'human')
  assert.equal(records[0].approve, true)
  assert.equal(records[0].fallback, true)
})

test('a failed review records the request and the model answer for debugging', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm, approval } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  llm.next = { text: '模型输出无法解析', finish: 'stop' }
  approval.nextOutcome = 'rejected'
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].fallback, true)
  const error = records[0].error
  assert.ok(error, 'the fallback record carries the debug detail')
  assert.equal(error.provider, 'ai')
  assert.equal(error.model, 'glm-5.3-flash')
  assert.equal(error.temperature, 0)
  assert.equal(typeof error.maxTokens, 'number')
  assert.match(error.system, /你是工具调用安全审核器/, 'the system message is the exact policy sent to the model')
  assert.match(error.prompt, /请审查以下工具调用请求/, 'the prompt is the exact review request')
  assert.match(error.prompt, /ls -la/, 'the prompt carries the reviewed call')
  assert.equal(error.response, '模型输出无法解析')
  assert.equal(error.thinking, '')
  assert.match(error.failure ?? '', /输出不可解析/)
})

test('a settled AI review records no debug detail', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, llm } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  llm.next = { text: '{"approve":false,"reason":"会删除数据"}', finish: 'stop' }
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'ai')
  assert.equal(records[0].error, undefined)
})

test('the records live in the plugin directory, one file per session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  await preExecute(ctx, makeExec(fakeAgent('sess-1', '/workspaces/demo')))
  await preExecute(ctx, makeExec(fakeAgent('sess-2', '/workspaces/demo')))
  const dir = join(home, 'dsh-safe-tool', 'reviews')
  assert.equal(readdirSync(dir).length, 2, 'one file per session')
})

test('the record limit drops the oldest records of a session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false, reviewRecordLimit: 2 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  for (const command of ['one', 'two', 'three']) {
    await preExecute(ctx, makeExec(agent, 'bash', { command }))
  }
  const records = readRecords(home, 'sess-1')
  assert.equal(records.length, 2, 'the session keeps only the configured number of records')
  const text = records.map(record => record.arguments).join(' ')
  assert.match(text, /three/, 'the newest record is kept')
  assert.match(text, /two/, 'the second newest record is kept')
  assert.doesNotMatch(text, /"one"/, 'the oldest record was dropped')
})

test('a limit of 0 keeps every record', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false, reviewRecordLimit: 0 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  for (const command of ['one', 'two', 'three']) {
    await preExecute(ctx, makeExec(agent, 'bash', { command }))
  }
  assert.equal(readRecords(home, 'sess-1').length, 3)
})

test('the size cap drops the oldest records of a session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  // One record is roughly 300 bytes; a 700-byte cap keeps two of them.
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false, reviewRecordMaxBytes: 700 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  for (const command of ['one', 'two', 'three']) {
    await preExecute(ctx, makeExec(agent, 'bash', { command }))
  }
  const records = readRecords(home, 'sess-1')
  assert.ok(records.length < 3, 'the size cap dropped at least one record')
  const text = records.map(record => record.arguments).join(' ')
  assert.match(text, /three/, 'the newest record is kept')
  assert.doesNotMatch(text, /"one"/, 'the oldest record was dropped')
})

// ─── Bridge routes ──────────────────────────────────────────────

test('the bridge lists and clears the records, and the tally with them', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, settings } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))

  const listed = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-list', { sessionId: 'sess-1' })
  assert.equal(listed.json.ok, true)
  assert.equal(listed.json.records.length, 1)
  assert.equal(listed.json.records[0].tool, 'bash')

  const cleared = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-clear', { sessionId: 'sess-1' })
  assert.equal(cleared.json.ok, true)
  assert.deepEqual(readRecords(home, 'sess-1'), [])
  assert.equal(tallyOf(settings, 'sess-1'), undefined, 'the tally goes with the records')
})

test('the reviews-list route refuses a body without a session id', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home })
  const answer = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-list', {})
  assert.equal(answer.code, 400)
})

test('the reviews-list route pages a session trail instead of shipping it whole', async (t) => {
  // The page size is the defensive bound on both ends: the trail file itself
  // may be unbounded, so the bridge answers one newest-first page per call
  // and the older records wait behind the cursor the client passes back.
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false, reviewRecordLimit: 0 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  for (let index = 0; index < 25; index += 1) {
    await preExecute(ctx, makeExec(agent, 'bash', { command: `cmd-${index + 1}` }))
  }

  const first = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-list', { sessionId: 'sess-1', limit: 20 })
  assert.equal(first.json.ok, true)
  assert.equal(first.json.records.length, 20, 'the page carries the newest 20')
  assert.equal(JSON.parse(first.json.records[0].arguments).command, 'cmd-25', 'the page is newest first')
  assert.equal(first.json.hasMore, true, 'older records are still stored')

  const second = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-list', {
    sessionId: 'sess-1',
    limit: 20,
    beforeId: first.json.records[19].id,
  })
  assert.equal(second.json.ok, true)
  assert.equal(second.json.records.length, 5, 'the next page carries the remaining older records')
  assert.equal(JSON.parse(second.json.records[0].arguments).command, 'cmd-5', 'still newest first')
  assert.equal(second.json.hasMore, false, 'nothing older is stored')

  const again = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-list', { sessionId: 'sess-1', limit: 20 })
  assert.equal(again.json.records.length, 20, 'a cursorless read answers the newest page again')
})

test('the reviews-summary route counts the stored records per session', async (t) => {
  // The plugin page's clearing UI lists the counters and the records of every
  // session together, so it needs both numbers for the same session.
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  await preExecute(ctx, makeExec(fakeAgent('sess-2', '/workspaces/demo')))

  const answer = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-summary', {})
  assert.equal(answer.json.ok, true)
  assert.equal(answer.json.sessions.length, 2)
  const first = answer.json.sessions.find(entry => entry.sessionId === 'sess-1')
  assert.ok(first, 'the summary names the session')
  assert.equal(first.count, 1)
  assert.ok(first.latest > 0, 'the summary carries the newest record time')

  // The summary follows the records: clearing a session empties it.
  await ctx.web.post('/api/dsh-safe-tool-settings/reviews-clear', { sessionId: 'sess-1' })
  const after = await ctx.web.post('/api/dsh-safe-tool-settings/reviews-summary', {})
  assert.equal(after.json.sessions.length, 1)
  assert.equal(after.json.sessions[0].sessionId, 'sess-2')
})
test('the git-versions route answers with the repository releases', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx } = await bootstrap(t, { home })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ name: 'v0.4.0', commit: { sha: 'a'.repeat(40) } }],
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ version: '0.4.0' }),
    }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const answer = await ctx.web.post('/api/dsh-safe-tool-settings/git-versions', {})
  assert.equal(answer.json.ok, true)
  assert.equal(answer.json.versions.length, 1)
  assert.equal(answer.json.versions[0].version, '0.4.0')
  assert.equal(answer.json.versions[0].commit, 'a'.repeat(40))
  assert.equal(answer.json.versions[0].spec, `github:GoshawkGGGG/dsh-safe-tool#${'a'.repeat(40)}`)
})

// ─── Session cleanup ────────────────────────────────────────────

test('session/disposed drops the tally and the records by default', async (t) => {
  // The host tears a deleted session down and announces it with
  // `session/disposed`. The default policy drops the session's counters and
  // its review trail with it — the counters have always gone this way.
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, settings } = await bootstrap(t, { home, config: { deleteReviewRecords: false } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  assert.equal(readRecords(home, 'sess-1').length, 1)

  const [handler] = ctx.listeners('session/disposed')
  handler.handler({ id: 'sess-1' })
  await new Promise(resolve => setTimeout(resolve, 10))

  assert.deepEqual(readRecords(home, 'sess-1'), [], 'the records go with the deleted session')
  assert.equal(tallyOf(settings, 'sess-1'), undefined)
})

test('the keep retention holds both the records and the tally', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, settings } = await bootstrap(t, {
    home,
    config: { deleteReviewRecords: false, reviewRecordRetention: 'keep' },
  })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  assert.equal(readRecords(home, 'sess-1').length, 1)

  const [handler] = ctx.listeners('session/disposed')
  handler.handler({ id: 'sess-1' })
  await new Promise(resolve => setTimeout(resolve, 10))

  assert.equal(readRecords(home, 'sess-1').length, 1, 'the records are kept')
  assert.notEqual(tallyOf(settings, 'sess-1'), undefined, 'the tally is kept')
})

// ─── Review context ─────────────────────────────────────────────

test('the review context carries the last user turns, never tool results', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { contextTurns: 3 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我看看这个仓库' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的' }, { type: 'tool-call', name: 'read', arguments: '{}' }] } } },
    { type: 'tool/result', data: { name: 'read', output: 'TOOL_OUTPUT_MARKER' } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  await preExecute(ctx, makeExec(agent))
  const prompt = calls.requests[0].messages[0].content[0].text
  assert.match(prompt, /请帮我看看这个仓库/)
  assert.doesNotMatch(prompt, /TOOL_OUTPUT_MARKER/, 'tool output never enters the review context')
  assert.doesNotMatch(prompt, /好的/, 'model output stays out unless it is asked for')
})

test('the review context carries the model output when it is asked for', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { contextTurns: 3, includeModelOutput: true } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我看看这个仓库' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '模型输出' }, { type: 'tool-call', name: 'read', arguments: '{}' }] } } },
    { type: 'tool/result', data: { name: 'read', output: 'TOOL_OUTPUT_MARKER' } },
  ]
  await preExecute(ctx, makeExec(agent))
  const prompt = calls.requests[0].messages[0].content[0].text
  assert.match(prompt, /模型输出/)
  assert.match(prompt, /工具调用：read/)
  assert.doesNotMatch(prompt, /TOOL_OUTPUT_MARKER/)
})

test('plugin injections enter the context only behind their own switch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { contextTurns: 3, includeSystemContext: true } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: '记忆内容' }] } },
  ]
  await preExecute(ctx, makeExec(agent))
  const prompt = calls.requests[0].messages[0].content[0].text
  assert.match(prompt, /记忆内容/)
  assert.match(prompt, /\[system\/plugin context\]/)
})

test('contextTurns 0 disables the context section', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home, config: { contextTurns: 0 } })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我看看这个仓库' }] } },
  ]
  await preExecute(ctx, makeExec(agent))
  const prompt = calls.requests[0].messages[0].content[0].text
  assert.doesNotMatch(prompt, /请帮我看看这个仓库/)
})

test('the prompt carries the tool facts and the approval criteria', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-'))
  const { ctx, calls } = await bootstrap(t, { home })
  const agent = fakeAgent('sess-1', '/workspaces/demo')
  await preExecute(ctx, makeExec(agent))
  const prompt = calls.requests[0].messages[0].content[0].text
  assert.match(prompt, /bash/)
  assert.match(prompt, /Run commands in a bash shell/)
  assert.match(prompt, /审批标准/)
  assert.match(prompt, /approve/)
})
