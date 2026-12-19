/**
 * The plugin's own review-record storage.
 *
 * Every file the plugin owns lives under one directory in the dsh data
 * directory: `<dsh home>/dsh-safe-tool/`. The approval criteria sit at its
 * root; the review records live in its `reviews/` sub-directory, one JSONL
 * file per session, so a session's trail can be read, listed and cleared on
 * its own.
 *
 * The records are the plugin's data, not the session's: no dsh session is
 * created for a review, and nothing is written into the session log.
 *
 * @module dsh-safe-tool/records
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReviewRecord } from './types.ts'

/** The plugin's directory inside the dsh data directory. */
export function pluginDataDir(): string {
  const home = process.env.DSH_HOME ?? join(process.env.HOME ?? '/tmp', '.dsh')
  return join(home, 'dsh-safe-tool')
}

/** The directory holding the per-session review records. */
export function recordsDir(): string {
  return join(pluginDataDir(), 'reviews')
}

/** How many records one session may keep, and how large its file may grow. */
export interface RecordLimits {
  /** Records kept per session; 0 keeps every record. */
  maxRecords: number
  /** Bytes one session's file may reach; 0 leaves the file unbounded. */
  maxBytes: number
}

/** One session's review-record summary: how many records it holds. */
export interface ReviewRecordSummary {
  /** The session the records belong to. */
  sessionId: string
  /** How many records the session holds. */
  count: number
  /** The time of the newest record (epoch milliseconds). */
  latest: number
}

/**
 * Encode one path segment so a session id can never escape the records
 * directory. Characters outside the safe set become `~XXXX` (upper-case hex),
 * the same shape the session backend uses for its own directories.
 */
function encodeSegment(raw: string): string {
  if (raw.length === 0) return '_empty'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** The records file of one session. */
export function sessionRecordsPath(sessionId: string): string {
  return join(recordsDir(), `${encodeSegment(sessionId)}.jsonl`)
}

/** The arguments text stored with one record, truncated to a readable size. */
const MAX_ARGUMENT_CHARS = 2000

/** Trim the stored arguments to the cap. */
export function clipArguments(text: string): string {
  return text.length > MAX_ARGUMENT_CHARS ? `${text.slice(0, MAX_ARGUMENT_CHARS)}…` : text
}

/**
 * Append one record to its session's file.
 *
 * The write is best-effort: a full disk or an unwritable directory must never
 * fail the review that produced the record.
 *
 * @param record - the record to append.
 * @param limits - the record limit and the file size cap of this session.
 */
export function appendRecord(record: ReviewRecord, limits: RecordLimits): void {
  try {
    mkdirSync(recordsDir(), { recursive: true })
    const path = sessionRecordsPath(record.sessionId)
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
    trimSessionFile(path, limits)
  } catch {
    // A record that cannot be stored is a lost trace, never a failed review.
  }
}

/**
 * Keep one session's file within its limits by dropping the oldest lines.
 *
 * The count limit is applied first, then the byte cap. Dropping is silent
 * for the reader: the trail shows what is there, and the limits are the
 * caller's own settings.
 */
function trimSessionFile(path: string, limits: RecordLimits): void {
  try {
    const content = readFileSync(path, 'utf8')
    const lines = content.split('\n').filter(line => line.trim().length > 0)
    let kept = lines
    if (limits.maxRecords > 0 && kept.length > limits.maxRecords) {
      kept = kept.slice(kept.length - limits.maxRecords)
    }
    if (limits.maxBytes > 0) {
      while (kept.length > 1 && bytesOf(kept) > limits.maxBytes) kept = kept.slice(1)
    }
    if (kept.length === lines.length && kept.every((line, index) => line === lines[index])) return
    writeFileSync(path, `${kept.join('\n')}\n`, 'utf8')
  } catch {
    // A file that cannot be trimmed keeps its records.
  }
}

/** The size in bytes of those lines, each with its line terminator. */
function bytesOf(lines: readonly string[]): number {
  let total = 0
  for (const line of lines) total += Buffer.byteLength(line, 'utf8') + 1
  return total
}

/**
 * Read one session's records, newest first.
 *
 * @param sessionId - the session whose records are read.
 * @returns the records, or an empty list when the session has none.
 */
export function listRecords(sessionId: string): ReviewRecord[] {
  try {
    const path = sessionRecordsPath(sessionId)
    if (!existsSync(path)) return []
    const records: ReviewRecord[] = []
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as ReviewRecord
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.id === 'string') records.push(parsed)
      } catch {
        // A damaged line is skipped; the rest of the trail stays readable.
      }
    }
    return records.reverse()
  } catch {
    return []
  }
}

/**
 * Summarise every session that holds records.
 *
 * The plugin page's clearing UI shows this beside the counters: the trail and
 * the counters describe the same reviews, so they are listed and cleared as
 * one thing.
 *
 * @returns one summary per session that has records.
 */
export function summarizeRecords(): ReviewRecordSummary[] {
  const summaries: ReviewRecordSummary[] = []
  try {
    const dir = recordsDir()
    if (!existsSync(dir)) return summaries
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.jsonl')) continue
      let count = 0
      let latest = 0
      let sessionId: string | undefined
      for (const line of readFileSync(join(dir, entry), 'utf8').split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        // A damaged line is still a stored record: it counts, and clearing the
        // session removes it with the rest.
        count += 1
        try {
          const parsed = JSON.parse(trimmed) as ReviewRecord
          if (parsed === null || typeof parsed !== 'object') continue
          if (typeof parsed.time === 'number' && parsed.time > latest) latest = parsed.time
          if (sessionId === undefined && typeof parsed.sessionId === 'string') sessionId = parsed.sessionId
        } catch {
          // Keep counting: the line is stored even when it cannot be parsed.
        }
      }
      if (count === 0) continue
      summaries.push({ sessionId: sessionId ?? entry.slice(0, -'.jsonl'.length), count, latest })
    }
  } catch {
    // A summary that cannot be read is an empty summary.
  }
  return summaries
}

/**
 * Clear one session's records, or every session's records.
 *
 * @param sessionId - the session to clear; absent clears all of them.
 */
export function clearRecords(sessionId?: string): void {
  try {
    if (sessionId !== undefined) {
      rmSync(sessionRecordsPath(sessionId), { force: true })
      return
    }
    const dir = recordsDir()
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.jsonl')) continue
      rmSync(join(dir, entry), { force: true })
    }
  } catch {
    // Best-effort: leftover records are inert.
  }
}
