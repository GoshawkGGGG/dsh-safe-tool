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

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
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
 * The walk finds where the kept window starts without ever holding the file:
 * at most `maxRecords` lines and `maxBytes` bytes stay, always at least the
 * newest line, and the rewrite carries only the kept window — bounded by the
 * caller's own settings, never by the file's size.
 */
function trimSessionFile(path: string, limits: RecordLimits): void {
  // Nothing to enforce: even scanning the file would tax every append on a
  // log that may be gigabytes.
  if (limits.maxRecords <= 0 && limits.maxBytes <= 0) return
  try {
    if (!existsSync(path)) return
    let keptLines = 0
    let keptBytes = 0
    let lastKeptStart = -1
    let cutStart = -1
    walkLinesBackward(path, ({ line, start }) => {
      keptLines += 1
      keptBytes += Buffer.byteLength(line, 'utf8') + 1
      if (keptLines > 1 && ((limits.maxRecords > 0 && keptLines > limits.maxRecords) || (limits.maxBytes > 0 && keptBytes > limits.maxBytes))) {
        // The window closes before this line: everything from the previous
        // kept line onwards stays, this line and the older ones go.
        cutStart = lastKeptStart
        return false
      }
      lastKeptStart = start
      return true
    })
    if (cutStart <= 0) return
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      const kept = Buffer.alloc(size - cutStart)
      readSync(fd, kept, 0, kept.length, cutStart)
      writeFileSync(path, kept)
    } finally {
      closeSync(fd)
    }
  } catch {
    // A file that cannot be trimmed keeps its records.
  }
}

/** The byte size of one chunk the backward line walk reads at a time. */
const WALK_CHUNK_BYTES = 64 * 1024
/**
 * The cap for the bytes one in-flight line may occupy while its start is
 * still unknown. A longer line can only be file damage (stored arguments are
 * clipped), so its oldest bytes are dropped: the parse downstream fails and
 * the line is skipped, and the walk's memory stays bounded whatever the file
 * holds.
 */
const WALK_LINE_CAP_BYTES = 8 * 1024 * 1024

/** What one backward line visit reports. */
interface WalkedLine {
  /** The line without its terminator. */
  line: string
  /** The file offset the line starts at. */
  start: number
}

/**
 * Walk one append-only file's complete lines from its end towards its start.
 *
 * At most one chunk plus one in-flight line is held in memory, so a
 * multi-gigabyte log is never read whole; the visit returns false to stop the
 * walk early.
 *
 * @param path - the file to walk.
 * @param visit - receives each complete line, newest first, with the file
 *   offset it starts at.
 * @returns whether the walk drained the file to its start.
 */
function walkLinesBackward(path: string, visit: (walked: WalkedLine) => boolean): boolean {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    // The bytes read so far that no complete line has been emitted from;
    // `tailStart` is the file offset tail begins at.
    let tail = Buffer.alloc(0)
    let tailStart = size
    let readEnd = size
    while (readEnd > 0) {
      const readStart = Math.max(0, readEnd - WALK_CHUNK_BYTES)
      const chunk = Buffer.alloc(readEnd - readStart)
      readSync(fd, chunk, 0, chunk.length, readStart)
      tail = Buffer.concat([chunk, tail])
      tailStart = readStart
      readEnd = readStart
      // Drain the complete lines off the end: everything after the last
      // newline is one line; the newline-less remainder waits for earlier
      // chunks and is the file's first line once the start is reached.
      let newline = tail.lastIndexOf(0x0A)
      while (newline !== -1) {
        const walked: WalkedLine = {
          line: tail.toString('utf8', newline + 1),
          start: tailStart + newline + 1,
        }
        tail = tail.subarray(0, newline)
        if (walked.line.length > 0 && !visit(walked)) return false
        newline = tail.lastIndexOf(0x0A)
      }
      if (tail.length > WALK_LINE_CAP_BYTES) {
        const dropped = tail.length - WALK_LINE_CAP_BYTES
        tail = tail.subarray(dropped)
        tailStart += dropped
      }
    }
    if (tail.length > 0) visit({ line: tail.toString('utf8'), start: tailStart })
    return true
  } catch {
    // A file that cannot be walked reads as empty; the callers answer with
    // what they collected.
    return false
  } finally {
    if (fd !== -1) closeSync(fd)
  }
}

/** Parse one stored JSONL line into a record, or undefined when damaged. */
function parseRecordLine(line: string): ReviewRecord | undefined {
  try {
    const parsed = JSON.parse(line) as ReviewRecord
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.id === 'string') return parsed
  } catch {
    // A damaged line is skipped; the rest of the trail stays readable.
  }
  return undefined
}

/** Reverse {@link encodeSegment}: a stored file name back into its session id. */
function decodeSegment(encoded: string): string {
  if (encoded === '_empty') return ''
  return encoded.replace(/~([0-9A-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

/** One page of a session's records, newest first. */
export interface RecordPage {
  /** The page's records, newest first. */
  records: ReviewRecord[]
  /** Whether records older than this page are still stored. */
  hasMore: boolean
}

/** The hard ceiling for one page, whatever the caller asked for: no request
    may pull an unbounded share of a file that itself may be unbounded. */
const MAX_PAGE_RECORDS = 200

/**
 * Read one page of a session's records, newest first.
 *
 * The trail loads a bounded page at a time — the defensive paging the
 * official trajectory ledger applies to its history — so neither the browser
 * nor this host ever holds a whole session file that itself may be unbounded.
 * The file is walked backward from its end in chunks: the memory cost is one
 * chunk plus one page, whatever the file weighs.
 *
 * @param sessionId - the session whose records are read.
 * @param limit - the wanted page size, clamped to {@link MAX_PAGE_RECORDS}.
 * @param beforeId - the id of the oldest record already loaded: the page
 *   carries the stored records older than it. Absent reads the newest page.
 */
export function listRecordPage(sessionId: string, limit: number, beforeId?: string): RecordPage {
  const size = Math.min(Math.max(Math.floor(limit), 1), MAX_PAGE_RECORDS)
  const path = sessionRecordsPath(sessionId)
  if (!existsSync(path)) return { records: [], hasMore: false }
  const records: ReviewRecord[] = []
  let hasMore = false
  // Newest first: skip the already-loaded records up to and including the
  // cursor, then collect the page. A cursor that is no longer in the file
  // (cleared or trimmed away meanwhile) scans to the file's start — bounded
  // in memory, and answered with an empty page so the paging stops.
  let skipping = beforeId !== undefined
  walkLinesBackward(path, ({ line }) => {
    if (skipping) {
      const parsed = parseRecordLine(line)
      if (parsed !== undefined && parsed.id === beforeId) skipping = false
      return true
    }
    const parsed = parseRecordLine(line)
    if (parsed !== undefined) {
      records.push(parsed)
      if (records.length >= size) {
        hasMore = true
        return false
      }
    }
    return true
  })
  return { records, hasMore }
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
      const path = join(dir, entry)
      let count = 0
      let latest = 0
      let newestSeen = false
      // The walk streams the file in chunks — a multi-gigabyte log is counted
      // without ever being held in memory. The newest record's time comes
      // from the file's last line alone: appends are chronological, so
      // parsing every line would read the whole file for one number.
      walkLinesBackward(path, ({ line }) => {
        if (line.trim().length === 0) return true
        count += 1
        if (!newestSeen) {
          newestSeen = true
          const parsed = parseRecordLine(line)
          if (parsed !== undefined && typeof parsed.time === 'number') latest = parsed.time
        }
        return true
      })
      if (count === 0) continue
      summaries.push({ sessionId: decodeSegment(entry.slice(0, -'.jsonl'.length)), count, latest })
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
