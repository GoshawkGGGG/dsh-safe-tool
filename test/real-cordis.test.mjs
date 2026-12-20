/**
 * Real-Cordis behavior tests: the plugin mounted in a real Cordis context.
 *
 * These exercise the wiring the in-memory fakes cannot: the real inject
 * ordering, the real settings service path ops, the real bridge routes and the
 * plugin's own review-record storage on disk.
 *
 * @module dsh-safe-tool/test
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withRealStack, fakeAgent } from './helpers/real-stack.mjs'

/** One pending tool call, as the runtime hands it to the waterfall. */
function makeExec(agent, name = 'bash', args = { command: 'ls -la' }, callId = 'call-real-1') {
  return { name, arguments: args, agent, callId, signal: new AbortController().signal }
}

/** The tally the plugin wrote for one session. */
function tallyOf(settings, sessionId) {
  const row = settings.describe().find(entry => entry.ns === 'dsh-safe-tool')
  return row?.value?.sessions?.[sessionId]
}

/** The records the plugin stored for one session. */
function recordsOf(home) {
  const dir = join(home, 'dsh-safe-tool', 'reviews')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.endsWith('.jsonl'))
    .flatMap(name => readFileSync(join(dir, name), 'utf8').split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line)))
}

/** Invoke the real waterfall: the plugin's listener runs first. */
async function preExecute(root, exec) {
  return root.waterfall(root, 'tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' }))
}

test('real cordis: a settled review writes one tally op to the plugin entry document', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home })
  t.after(() => stack.teardown())

  const agent = fakeAgent('sess-real-1', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent))

  assert.equal(stack.calls.requests.length, 1, 'one model request was sent')
  assert.equal(stack.calls.requests[0].provider, 'ai')
  assert.equal(stack.calls.requests[0].model, 'glm-5.3-flash')
  assert.equal(stack.settings.mutations.length, 1)
  assert.deepEqual(stack.settings.mutations[0].ops, [{
    op: 'set',
    path: ['sessions', 'sess-real-1'],
    value: { total: 1, approved: 1, denied: 0, errorDenied: 0 },
  }])
})

test('real cordis: a denied review is tallied as denied, and clear-all resets the dict', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home, answer: '{"approve":false,"reason":"有风险"}' })
  t.after(() => stack.teardown())

  const agent = fakeAgent('sess-real-2', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent))
  assert.deepEqual(tallyOf(stack.settings, 'sess-real-2'), { total: 1, approved: 0, denied: 1, errorDenied: 0 })

  const cleared = await stack.bridge('/api/dsh-safe-tool-settings/stats-clear', {})
  assert.equal(cleared.ok, true)
  assert.deepEqual(stack.settings.documents.get('dsh-safe-tool').sessions, {})
})

test('real cordis: the review record is written under the plugin directory and the bridge lists it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home, config: { deleteReviewRecords: false } })
  t.after(() => stack.teardown())

  const agent = fakeAgent('sess-real-3', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent))

  const records = recordsOf(home)
  assert.equal(records.length, 1)
  assert.equal(records[0].sessionId, 'sess-real-3')
  assert.equal(records[0].tool, 'bash')
  assert.equal(records[0].approve, true)

  const listed = await stack.bridge('/api/dsh-safe-tool-settings/reviews-list', { sessionId: 'sess-real-3' })
  assert.equal(listed.ok, true)
  assert.equal(listed.records.length, 1)
  assert.equal(listed.records[0].tool, 'bash')
})

test('real cordis: the export route streams the stored trail file verbatim', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home, config: { deleteReviewRecords: false } })
  t.after(() => stack.teardown())

  // Two distinct reviews (different args dodge the verdict cache) so the
  // stored file holds two JSONL lines — a single-line body would parse as
  // JSON and could not prove the raw-stream path.
  const agent = fakeAgent('sess-real-export', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent, 'bash', { command: 'ls -la' }, 'call-exp-1'))
  await preExecute(stack.root, makeExec(agent, 'write', { path: '/tmp/x', content: 'x' }, 'call-exp-2'))
  assert.equal(recordsOf(home).length, 2)

  const exported = await stack.bridge('/api/dsh-safe-tool-settings/reviews-export', { sessionId: 'sess-real-export' })
  assert.equal(exported.code, 200, 'the export answers 200')
  assert.match(exported.headers['content-disposition'], /filename="dsh-safe-tool-review-sess-real-export\.jsonl"/, 'the download name carries the full session id')
  const lines = exported.body.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line))
  assert.equal(lines.length, 2, 'the streamed body carries every stored record')
  assert.equal(lines[0].sessionId, 'sess-real-export')
  assert.equal(lines[1].tool, 'write')
})

test('real cordis: flipping the record switch clears the stored records', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home, config: { deleteReviewRecords: false } })
  t.after(() => stack.teardown())

  const agent = fakeAgent('sess-real-4', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent))
  assert.equal(recordsOf(home).length, 1)

  stack.flipDeleteReviewRecords(true)
  // The next review observes the flip and drops what was kept before it.
  await preExecute(stack.root, makeExec(agent, 'bash', { command: 'pwd' }))
  assert.equal(recordsOf(home).length, 0, 'the switch promises no trace')
})

test('real cordis: session/disposed drops the tally and the records', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home, config: { deleteReviewRecords: false } })
  t.after(() => stack.teardown())

  const agent = fakeAgent('sess-real-5', '/workspaces/demo')
  await preExecute(stack.root, makeExec(agent))
  assert.equal(recordsOf(home).length, 1)

  stack.root.emit('session/disposed', { id: 'sess-real-5' })
  await new Promise(resolve => setTimeout(resolve, 50))

  assert.equal(recordsOf(home).length, 0)
  assert.equal(tallyOf(stack.settings, 'sess-real-5'), undefined)
})

test('real cordis: the bridge routes are all registered', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dshst-real-'))
  const stack = await withRealStack(t, { home })
  t.after(() => stack.teardown())

  for (const route of [
    '/api/dsh-safe-tool-settings/stats-list',
    '/api/dsh-safe-tool-settings/stats-clear',
    '/api/dsh-safe-tool-settings/reviews-list',
    '/api/dsh-safe-tool-settings/reviews-summary',
    '/api/dsh-safe-tool-settings/reviews-clear',
    '/api/dsh-safe-tool-settings/reviews-export',
    '/api/dsh-safe-tool-settings/criteria-read',
    '/api/dsh-safe-tool-settings/criteria-write',
    '/api/dsh-safe-tool-settings/git-versions',
  ]) {
    assert.ok(stack.calls.bridgeRoutes.includes(route), `bridge route ${route} registered`)
  }
})
