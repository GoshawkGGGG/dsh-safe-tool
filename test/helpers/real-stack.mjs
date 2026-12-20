/**
 * Real-cordis assembly harness for the host half.
 *
 * A REAL `Context` from `@deepseek-ai/cordis` mounts the plugin under test next
 * to a service-provider plugin, so a run exercises real inject ordering, real
 * `ctx.inject` scoping, real effect disposal and a real
 * `waterfall('tools/pre-execute')` dispatch — not a hand-rolled event loop.
 *
 * The collaborators are stand-ins (the real ones need a full profile, a model
 * route and a session store); what the tests assert is the plugin's own contract
 * with them: the exact model request, the settings path ops, the bridge routes
 * and the review decision.
 *
 * @module dsh-safe-tool/test/helpers
 */

import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { requirePlatformPackages } from './preconditions.mjs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'

export const DSH_AI = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
export const BUNDLE = new URL('../../lib/index.js', import.meta.url).href

export const loadFromDsh = (pkg) =>
  import(pathToFileURL(join(DSH_AI, pkg, 'lib/index.js')).href)

/** Poll until `fn()` is truthy or the deadline passes. */
export async function waitFor(fn, ms = 3000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) return undefined
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** A minimal live agent shape the approval path reads. */
export function fakeAgent(id, cwd, meta) {
  return {
    id,
    session: { id, header: { id, cwd, ...(meta?.origin !== undefined ? { origin: meta.origin } : {}) } },
    options: { provider: 'ai', model: 'glm-5.3-flash' },
    model: { current: () => undefined },
  }
}

/** Apply one ordered path op to a plain-object document (`applyPathOp` shape). */
function applyPathOp(document, op) {
  const walk = (input, path) => {
    const [head, ...rest] = path
    if (head === undefined) return op.op === 'set' ? structuredClone(op.value) : undefined
    const value = input ?? {}
    const result = (typeof value === 'object' && value !== null && !Array.isArray(value)) ? { ...value } : {}
    const child = walk(result[head], rest)
    if (child === undefined) delete result[head]
    else result[head] = child
    return result
  }
  return walk(document, op.path)
}

/**
 * Mount the plugin in a real Cordis context.
 *
 * @param t - node:test context (registers env restoration).
 * @param options - `home` to use as DSH_HOME; `answer` to script the model's
 *   reply; `config` to override the plugin's configuration.
 * @returns handles the assertions need, plus a teardown.
 */
export async function withRealStack(t, { home, answer, config } = {}) {
  // Fail loudly when the harness packages this stack borrows are absent.
  requirePlatformPackages()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  })

  const calls = { requests: [], bridgeRoutes: [], approvalRequests: [] }

  // Faithful stand-in for the host settings service (`SettingsForms`), reduced
  // to what the tallies use: one document per entry id, a describe projection,
  // and ordered path ops. `notifications` records the platform edge that the
  // browser half listens for.
  const settings = {
    documents: new Map([['dsh-safe-tool', { sessions: {} }]]),
    mutations: [],
    notifications: [],
    describe() {
      return [...settings.documents.entries()].map(([ns, value]) => ({ ns, value: structuredClone(value) }))
    },
    async mutate(ns, ops, expectedRevision) {
      const document = settings.documents.get(String(ns))
      if (document === undefined) throw new Error(`No configurable plugin entry "${String(ns)}"`)
      settings.mutations.push({ ns: String(ns), ops: structuredClone(ops), expectedRevision })
      settings.documents.set(
        String(ns),
        ops.reduce((accumulated, op) => applyPathOp(accumulated, op), document),
      )
      settings.notifications.push(String(ns))
    },
  }

  const routes = new Map()
  const webServer = {
    register(route) {
      calls.bridgeRoutes.push(route.path)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }

  // The plugin's own model request: one call, one answer.
  const llm = {
    listProviders: () => [{ id: 'ai', name: 'AI' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model }),
    stream: (options) => {
      calls.requests.push(options)
      const text = typeof answer === 'function' ? answer(options) : (answer ?? '{"approve":true,"reason":"安全"}')
      return (async function* () {
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }

  const approval = {
    request: async (req) => {
      calls.approvalRequests.push(req)
      return 'rejected'
    },
  }

  // The real ToolRuntime surface this plugin uses: `get` reads one tool's
  // schema for the review prompt.
  const tools = {
    get: () => ({ description: 'Run commands in a bash shell' }),
    getAll: () => [{ name: 'bash' }, { name: 'write' }, { name: 'read' }],
  }

  const collaborators = {
    name: 'test-collaborators',
    apply(c) {
      c.provide('llm', llm)
      c.provide('approval', approval)
      c.provide('tools', tools)
      c.provide('webServer', webServer)
      c.provide('settings', settings)
    },
  }

  const root = new Context()
  root.plugin(collaborators)

  const plugin = await import(BUNDLE)
  // Volatile fields: schemastery wraps raw values into `{ get(), [write]() }`
  // references during Config validation. Tests flip the validated reference
  // directly via the cosmokit write symbol (the loader does the same).
  root.plugin(plugin, {
    enabled: true,
    provider: undefined,
    model: undefined,
    maxTokens: 2048,
    timeoutMs: 2000,
    humanTimeoutMs: 1000,
    filterMode: 'deny-list',
    tools: ['bash', 'write'],
    autoAllowPatterns: [],
    deleteReviewRecords: true,
    sessions: {},
    ...(config ?? {}),
  })

  const ready = await waitFor(() => root.get('webServer') !== undefined && calls.bridgeRoutes.length >= 5)
  assert.ok(ready, 'the plugin became active and registered its bridge routes')

  // Flip `deleteReviewRecords` on the running fiber's validated config.
  const WRITE = Symbol.for('cosmokit.volatile.write')
  const flipDeleteReviewRecords = (value) => {
    // `root.registry.get(plugin)` resolves the runtime by the plugin's apply
    // function identity; the runtime holds the live fiber(s).
    const runtime = root.registry.get(plugin)
    if (!runtime) throw new Error('dsh-safe-tool runtime not registered')
    // DisposableList is array-like: iterate to find the live fiber.
    let fiber
    for (const f of runtime.fibers) { fiber = f; break }
    if (!fiber) throw new Error('dsh-safe-tool has no live fiber')
    const effective = fiber.effectiveConfig
    if (effective?.deleteReviewRecords?.[WRITE]) {
      effective.deleteReviewRecords[WRITE](value)
    } else {
      throw new Error('volatile reference not found on effectiveConfig')
    }
  }

  return {
    root,
    calls,
    settings,
    llm,
    approval,
    home,
    flipDeleteReviewRecords,
    async bridge(path, body) {
      const route = routes.get(path)
      assert.ok(route, `bridge route ${path} registered`)
      return dispatchBridge(route, body)
    },
    async teardown() {
      try { await root.fiber.dispose() } catch { /* already disposed */ }
    },
  }
}

/** Drive one registered bridge route's handler with synthetic req/res. */
export async function dispatchBridge(route, body) {
  // A real Writable: streaming handlers (the export route pipes a file) need
  // the full stream contract, and writeJson's end(payload) lands here as an
  // ordinary chunk — one reconstruction path serves both shapes.
  let done
  const finished = new Promise(resolve => { done = resolve })
  const chunks = []
  const res = new Writable({
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback() },
    final(callback) { done(); callback() },
  })
  res.on('error', () => done())
  res.code = undefined
  res.headers = undefined
  res.writeHead = (code, headers) => { res.code = code; res.headers = headers }
  const req = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    on(event, handler) {
      if (event === 'data') handler(Buffer.from(JSON.stringify(body ?? {})))
      if (event === 'end') setImmediate(() => handler())
    },
  }
  await route.handler(req, res)
  await finished
  const text = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(text) } catch {
    // Streaming routes answer with raw file bodies (JSONL and friends), which
    // only sometimes parse; hand the caller the raw envelope instead.
    return { code: res.code, headers: res.headers, body: text }
  }
}
