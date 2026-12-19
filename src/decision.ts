/**
 * Decision parsing for one review response.
 *
 * The review request asks the model for a single JSON object, but models
 * differ in how strictly they honour that: some answer with the object, some
 * wrap it in prose or a code fence, some answer with plain key-value lines.
 * These parsers walk from the strictest shape to the loosest one and stop at
 * the first decision they can read.
 *
 * The security rule the chain encodes: the model's authoritative verdict is
 * the LAST thing it writes, so candidates are read in reverse order — an
 * earlier JSON object (a copied tool argument, a command body) must never
 * outrank the final verdict.
 *
 * @module dsh-safe-tool/decision
 */

import type { ReviewDecision } from './types.ts'

/** One text or reasoning block of a model answer. */
export interface DecisionTextBlock {
  type: string
  text?: string
}

/** Normalise every common boolean-ish representation to `true` / `false`. */
function normalizeApprove(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0 ? value > 0 : false
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  const truthful = ['true', 'yes', 'y', 'ok', 'okay', '1', '是', '允许', '批准', '通过', '同意', '可以', '安全', '正确', 'approve', 'approved', 'allow', 'allowed', 'safe', 'pass', 'execute']
  const falsy = ['false', 'no', 'n', '0', '否', '拒绝', '驳回', '不允许', '不通过', '不同意', '不可以', '不安全', '错误', 'reject', 'rejected', 'deny', 'denied', 'unsafe', 'block', 'refuse']
  if (truthful.includes(v)) return true
  if (falsy.includes(v)) return false
  return undefined
}

/** Normalise a reason value to a bounded string, or `undefined`. */
function normalizeReason(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  let s: string
  if (typeof value === 'string') {
    s = value
  } else {
    const json = JSON.stringify(value)
    if (json === undefined) return undefined
    s = json
  }
  s = s.trim()
  return s === '' ? undefined : s.slice(0, 200)
}

/** Field-name variants accepted as the approve flag (JSON or key-value). */
const APPROVE_KEYS = ['approve', 'approved', 'allow', 'allowed', 'safe', 'is_safe', 'isSafe', 'can_execute', 'canExecute', 'should_execute', 'shouldExecute', 'decision', '批准', '是否批准', '是否允许', '是否执行', '是否安全']
/** Field-name variants accepted as the reason. */
const REASON_KEYS = ['reason', 'reasoning', 'explanation', 'why', '说明', '原因', '理由', '备注']

/** Try to read `{approve, reason}` from an already-parsed plain object. */
function decisionFromRecord(obj: Record<string, unknown>): ReviewDecision | undefined {
  const approve = pickApprove(obj)
  if (approve === undefined) return undefined
  const reason = pickReason(obj)
  return { approve, reason: reason ?? '（模型未提供原因）' }
}

/** Scan a record's keys (case/normalised) for the approve flag. */
function pickApprove(obj: Record<string, unknown>): boolean | undefined {
  for (const key of APPROVE_KEYS) {
    const value = lookupKey(obj, key)
    if (value === undefined) continue
    const normalized = normalizeApprove(value)
    if (normalized !== undefined) return normalized
  }
  return undefined
}

/** Scan a record's keys (case/normalised) for the reason. */
function pickReason(obj: Record<string, unknown>): string | undefined {
  for (const key of REASON_KEYS) {
    const value = lookupKey(obj, key)
    if (value === undefined) continue
    const normalized = normalizeReason(value)
    if (normalized !== undefined) return normalized
  }
  return undefined
}

/** Case-insensitive key lookup across the record's own keys. */
function lookupKey(obj: Record<string, unknown>, want: string): unknown {
  const target = want.toLowerCase()
  for (const [key, value] of Object.entries(obj)) {
    if (key.trim().toLowerCase() === target) return value
  }
  return undefined
}

/**
 * Parse a decision out of free-form text. Tries, in order: a JSON object
 * (possibly fenced or surrounded by prose), then key-value lines. Returns
 * `undefined` when nothing recognisable is found.
 */
export function decisionFromText(text: string): ReviewDecision | undefined {
  // Strategy A: walk the balanced `{...}` objects in REVERSE order (the
  // trailing object first) and return the FIRST one that yields a decision.
  // This is a security boundary: the verdict is the last thing the model
  // writes, so we must never let an earlier JSON (a copied tool argument, a
  // command body) outrank it.
  for (const jsonCandidate of extractJsonObjectsReverse(text)) {
    const parsed = safeJsonParse(jsonCandidate)
    if (parsed !== undefined && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const fromJson = decisionFromRecord(parsed as Record<string, unknown>)
      if (fromJson !== undefined) return fromJson
    }
  }

  // Strategy B: key-value lines — `approve: true` / `reason: ...` (incl. 中文).
  return decisionFromKeyValueLines(text)
}

/**
 * Extract every balanced `{...}` span from `text`, in REVERSE order (last
 * first). The model's authoritative decision JSON sits at the very end of its
 * reply; everything before it is noise that must never be mistaken for the
 * verdict.
 */
function extractJsonObjectsReverse(text: string): string[] {
  const result: string[] = []
  let searchEnd = text.length
  // `String.lastIndexOf` clamps a negative fromIndex to 0, so a `{` at index 0
  // would be found again on every pass and never terminate. The loop must
  // stop once the search window is exhausted (`searchEnd === 0` means the
  // index-0 candidate was the last one processed).
  while (searchEnd > 0) {
    const open = text.lastIndexOf('{', searchEnd - 1)
    if (open === -1) break
    const candidate = scanBalancedObject(text, open)
    if (candidate !== undefined) result.push(candidate)
    searchEnd = open
  }
  return result
}

/** Scan from `start` to its matching `}`, honouring strings; undefined if unbalanced. */
function scanBalancedObject(text: string, start: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = true
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return undefined
}

/** Fold raw newlines inside string literals into spaces so multi-line values parse. */
function foldInnerNewlines(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = true
        out += ch
        continue
      }
      if (ch === '\\') {
        escaped = true
        out += ch
        continue
      }
      if (ch === '"') {
        inString = false
        out += ch
        continue
      }
      // A raw newline inside a string value is illegal JSON; fold it to a
      // space so the (Chinese, single-line-ish) reason survives without
      // breaking the parse. Structural newlines stay untouched.
      if (ch === '\n' || ch === '\r') {
        out += ' '
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    out += ch
  }
  return out
}

/** `JSON.parse` with tolerant preprocessing for non-standard encodings. */
function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Fall through to permissive forms.
  }
  // Normalise CJK full-width punctuation that Chinese-facing models commonly
  // emit in place of ASCII JSON syntax: curly double/single quotes, full-width
  // colon and comma. Then fold raw newlines inside string values.
  const normalized = foldInnerNewlines(
    text
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\uFF1A/g, ':')
      .replace(/\uFF0C/g, ','),
  )
  const attempts = [
    normalized,
    // Unquoted keys → quoted keys (`approve:` → `"approve":`).
    normalized.replace(/([{,]\s*)([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*)\s*:/g, '$1"$2":'),
    // Single-quoted strings → double-quoted.
    normalized.replace(/'([^']*)'/g, '"$1"'),
  ]
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate)
    } catch {
      // try next
    }
  }
  return undefined
}

/** Parse `approve: ...` / `reason: ...` (and 中文 equivalents) from key-value lines. */
function decisionFromKeyValueLines(text: string): ReviewDecision | undefined {
  const approveLine = new RegExp(
    `(${APPROVE_KEYS.map(escapeRegExp).join('|')})\\s*[:：=]\\s*(.+)`,
    'i',
  )
  const reasonLine = new RegExp(
    `(${REASON_KEYS.map(escapeRegExp).join('|')})\\s*[:：=]\\s*(.+)`,
    'i',
  )
  let approve: boolean | undefined
  let reason: string | undefined
  // Walk lines in REVERSE order: the model's final verdict is the trailing
  // one, so the last `approve`/`reason` seen wins — an earlier copied key-value
  // (e.g. a quoted tool argument re-emitted verbatim) must never outrank it.
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (approve === undefined) {
      const m = line.match(approveLine)
      if (m) approve = normalizeApprove((m[2] ?? '').trim())
    }
    if (reason === undefined) {
      const n = line.match(reasonLine)
      if (n) reason = normalizeReason((n[2] ?? '').trim())
    }
    if (approve !== undefined && reason !== undefined) break
  }
  if (approve === undefined) return undefined
  return { approve, reason: reason ?? '（模型未提供原因）' }
}

/** Escape a literal for embedding in a `RegExp`. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parse one review answer into a decision.
 *
 * @param text - the model's complete answer.
 * @returns the decision, or `undefined` when nothing recognisable was found.
 */
export function parseDecisionText(text: string): ReviewDecision | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  return decisionFromText(trimmed)
}
