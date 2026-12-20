/**
 * The review request: one model call, issued by this plugin.
 *
 * The plugin owns the request end to end — it asks the configured dsh model
 * route to judge one tool call and reads the answer itself. No subagent runs,
 * no dsh session is created, and no review artifact is written into the
 * session log; the verdict and its record belong to the plugin.
 *
 * The request shape follows the official
 * `@deepseek-ai/dsh-experimental-auto-review` plugin: a one-shot call on
 * `ctx.llm.stream` with the provider/model route the session already uses,
 * a system policy, and one user message carrying the action to judge.
 *
 * @module dsh-safe-tool/reviewer
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only (erased at build time): binding the real request and chunk
// contracts turns a platform contract change into a compile error instead of
// a runtime TypeError.
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { parseDecisionText } from './decision.ts'
import type { ReviewDecision } from './types.ts'

/** The policy the reviewer answers under, sent as the request's system message. */
export const REVIEW_SYSTEM = [
  '你是工具调用安全审核器。你会看到一次待执行的工具调用与审批标准。',
  '判断该调用是否安全、是否应当执行。',
  '只输出一个 JSON 对象，不要输出任何其它文字，也不要使用 Markdown 代码块：',
  '{"approve": true 或 false, "reason": "不超过 50 字的中文理由"}',
].join('\n')

/** One review request. */
export interface ReviewerRequest {
  /** Fully-built review prompt text, ready to send to the model. */
  prompt: string
  /** The provider route the request uses. */
  provider: string
  /** The model id the request uses. */
  model: string
  /** Maximum tokens the answer may consume. */
  maxTokens: number
  /** Timeout in milliseconds for the whole request. */
  timeoutMs: number
}

/** What one review produced. */
export interface ReviewOutcome {
  /** The verdict, or a fallback marker when the model could not decide. */
  decision: ReviewDecision
  /** How long the request took, in milliseconds. */
  durationMs: number
  /** The model's raw answer, empty when the request produced none. */
  answer: string
  /** The model's reasoning text, empty when the stream carried none. */
  thinking: string
  /** Whether the request failed to produce a settled verdict (timeout, error, truncation, unparsable). */
  failed: boolean
  /** The failure diagnostic, empty on a settled verdict. */
  failure: string
}

/** The subset of the host LLM service this plugin uses. */
interface LlmStreamService {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * Collects the text of one answer while the stream runs.
 *
 * Deltas and the assembled block carry the same text, so the assembled block
 * wins wherever it arrived; a delta-only adapter still contributes its text.
 * Blocks are joined in index order, which keeps the model's final verdict
 * last — the order the decision parsers rely on.
 */
class AnswerCollector {
  /** The text carried by each block, in arrival order. */
  private readonly deltas = new Map<number, string>()
  /** The assembled text of each block, when the adapter delivered one. */
  private readonly blocks = new Map<number, string>()
  /** The reasoning text carried by each block, in arrival order. */
  private readonly reasoningDeltas = new Map<number, string>()
  /** The assembled reasoning text of each block, when the adapter delivered one. */
  private readonly reasoningBlocks = new Map<number, string>()
  /** The terminal finish reason, when the stream delivered one. */
  reason: { kind: string; failure?: unknown } | undefined

  /** Fold one chunk into the collected answer. */
  push(chunk: StreamChunk): void {
    if (chunk.type === 'text-delta') {
      this.deltas.set(chunk.index, (this.deltas.get(chunk.index) ?? '') + chunk.text)
      return
    }
    if (chunk.type === 'reasoning-delta') {
      this.reasoningDeltas.set(chunk.index, (this.reasoningDeltas.get(chunk.index) ?? '') + chunk.text)
      return
    }
    if (chunk.type === 'block-end') {
      const block = chunk.block as { type?: string; text?: unknown } | undefined
      if (block?.type === 'text' && typeof block.text === 'string') this.blocks.set(chunk.index, block.text)
      else if (block?.type === 'reasoning' && typeof block.text === 'string') this.reasoningBlocks.set(chunk.index, block.text)
      return
    }
    if (chunk.type === 'finish') this.reason = chunk.reason as { kind: string; failure?: unknown }
  }

  /** The answer's text, newest block last. */
  text(): string {
    const indexes = [...new Set([...this.deltas.keys(), ...this.blocks.keys()])].sort((left, right) => left - right)
    const parts: string[] = []
    for (const index of indexes) {
      const text = this.blocks.get(index) ?? this.deltas.get(index) ?? ''
      if (text.trim().length > 0) parts.push(text)
    }
    return parts.join('\n').trim()
  }

  /** The reasoning's text, newest block last — same folding rules as the answer. */
  thinking(): string {
    const indexes = [...new Set([...this.reasoningDeltas.keys(), ...this.reasoningBlocks.keys()])].sort((left, right) => left - right)
    const parts: string[] = []
    for (const index of indexes) {
      const text = this.reasoningBlocks.get(index) ?? this.reasoningDeltas.get(index) ?? ''
      if (text.trim().length > 0) parts.push(text)
    }
    return parts.join('\n').trim()
  }
}

/**
 * Describe a failed review so the fallback reason names the real shape: a
 * transport failure carries its own diagnostic, while an empty answer means
 * the model never produced anything readable.
 */
function describeFailure(reason: { kind: string; failure?: unknown } | undefined, answer: string): string {
  const failure = reason?.failure as { message?: unknown; code?: unknown } | undefined
  const detail = typeof failure?.message === 'string' && failure.message.length > 0
    ? failure.message.slice(0, 80)
    : typeof failure?.code === 'string' && failure.code.length > 0
      ? failure.code.slice(0, 80)
      : undefined
  const shape = `结束原因=${reason?.kind ?? '未知'}，输出=${answer.length} 字`
  return detail !== undefined ? `${detail}；${shape}` : `模型未交付可解析的审核结果；${shape}`
}

/**
 * Run one review request and read its verdict.
 *
 * The failure mapping is the plugin's long-standing one: a timeout denies the
 * call outright, while a model failure, a truncated answer or an unparsable
 * answer produces a fallback marker so the caller can ask a human instead.
 *
 * @param ctx - the host context, carrying the `llm` service.
 * @param request - the review parameters.
 * @returns the verdict and how long the request took.
 */
export async function startReviewer(ctx: Context, request: ReviewerRequest): Promise<ReviewOutcome> {
  const llm = ctx.get('llm', false) as LlmStreamService | undefined
  if (llm === undefined || typeof llm.stream !== 'function') {
    throw new Error('dsh-safe-tool: the llm service is unavailable — the review model route cannot be used')
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), request.timeoutMs)
  const startedAt = Date.now()

  try {
    const answer = new AnswerCollector()
    const stream = llm.stream({
      provider: request.provider,
      model: request.model,
      system: REVIEW_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
      temperature: 0,
      maxTokens: request.maxTokens,
      signal: controller.signal,
    })
    for await (const chunk of stream) answer.push(chunk)

    const durationMs = Date.now() - startedAt
    const text = answer.text()
    const thinking = answer.thinking()
    const reason = answer.reason
    let failure = ''

    if (controller.signal.aborted && reason?.kind !== 'stop') {
      failure = `审核超时（>${request.timeoutMs}ms）`
      return {
        decision: { approve: false, reason: `审核超时（>${request.timeoutMs}ms），已拒绝` },
        durationMs,
        answer: text,
        thinking,
        failed: true,
        failure,
      }
    }
    if (reason?.kind === 'error' || reason?.kind === 'aborted') {
      failure = describeFailure(reason, text)
      return {
        decision: { approve: false, fallback: true, reason: `审核服务异常：${describeFailure(reason, text)}` },
        durationMs,
        answer: text,
        thinking,
        failed: true,
        failure,
      }
    }

    const parsed = parseDecisionText(text)
    if (parsed !== undefined) return { decision: parsed, durationMs, answer: text, thinking, failed: false, failure }

    if (reason?.kind === 'max-tokens') {
      // A reasoning-heavy reviewer can spend the whole budget thinking and
      // never answer; the remedy is a larger maxTokens, not a larger timeout.
      failure = `输出被截断（maxTokens=${request.maxTokens}）`
      return {
        decision: {
          approve: false,
          fallback: true,
          reason: `审核未完成：审核模型未能在 maxTokens=${request.maxTokens} 内产出决策（输出被截断）`,
        },
        durationMs,
        answer: text,
        thinking,
        failed: true,
        failure,
      }
    }
    failure = '输出不可解析'
    return {
      decision: { approve: false, fallback: true, reason: '无法解析审批结果，回退人工审批' },
      durationMs,
      answer: text,
      thinking,
      failed: true,
      failure,
    }
  } catch (error) {
    const durationMs = Date.now() - startedAt
    if (controller.signal.aborted) {
      const failure = `审核超时（>${request.timeoutMs}ms）`
      return {
        decision: { approve: false, reason: `审核超时（>${request.timeoutMs}ms），已拒绝` },
        durationMs,
        answer: '',
        thinking: '',
        failed: true,
        failure,
      }
    }
    const failure = `审核服务异常：${String(error).slice(0, 100)}`
    return {
      decision: { approve: false, fallback: true, reason: `审核服务异常：${String(error).slice(0, 100)}` },
      durationMs,
      answer: '',
      thinking: '',
      failed: true,
      failure,
    }
  } finally {
    clearTimeout(timeoutId)
  }
}
