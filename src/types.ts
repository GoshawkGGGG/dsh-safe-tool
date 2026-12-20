/** Shared type definitions for the AI approval plugin. */

export interface ApprovalConfig {
  /** Master switch — when false, the plugin does nothing. */
  enabled: boolean
  /** dsh-registered provider ID for the review model; omitted = inherit from the calling session. */
  provider?: string | undefined
  /** Model name for the review request; omitted = inherit from the calling session. */
  model?: string | undefined
  /** Maximum tokens the review request may consume. */
  maxTokens: number
  /** Timeout in milliseconds for a single review request. */
  timeoutMs: number
  /** Timeout in milliseconds for human approval fallback. */
  humanTimeoutMs: number
  /** Tool filter mode: 'deny-list' blocks listed tools; 'allow-list' only allows listed tools. */
  filterMode: 'deny-list' | 'allow-list'
  /** Tool names that determine whether review is triggered. */
  tools: string[]
  /**
   * Regular expressions matched against the JSON-serialised tool arguments.
   * A match skips the review entirely (fast-path allow).
   */
  autoAllowPatterns: string[]
  /**
   * When true (default), a review leaves no trace: the record is not kept.
   * When false, the review record is saved and shown in the session's review trail.
   */
  deleteReviewRecords: boolean
  /**
   * How many records one session keeps. 0 keeps every record.
   *
   * The oldest records are dropped once the session passes the limit, so a
   * long-running session cannot grow its trail without bound.
   */
  reviewRecordLimit: number
  /**
   * The largest review-record file one session may reach, in bytes.
   * 0 keeps the file unbounded; the record limit still applies.
 */
  reviewRecordMaxBytes: number
  /**
   * When a session's review trail and its tally are dropped.
   *
   * `on-session-delete` drops both when the session is deleted — the host
   * tears the session down and announces it with `session/disposed` — and is
   * the default, matching what the tally has always done. `keep` holds both
   * until they are cleared by hand.
   */
  reviewRecordRetention: 'on-session-delete' | 'keep'
  /**
   * How many of the main session's most recent turns enter the review prompt
   * as background context (default 3; 0 disables the context section).
   */
  contextTurns: number
  /**
   * When true, the context also carries the model's outputs for those turns
   * (assistant text and tool calls); tool results are never included.
   */
  includeModelOutput: boolean
  /**
   * When true, the context also carries platform-injected user-role content
   * (memory, skills, runtime context), labeled by source; default collects
   * genuine user input only.
   */
  includeSystemContext: boolean
}

/** Tool filter configuration: which tools trigger review. */
export interface ToolFilterConfig {
  mode: 'deny-list' | 'allow-list'
  tools: string[]
}

/** Parsed approval decision from one review request. */
export interface ReviewDecision {
  /** Whether the command should be executed. */
  approve: boolean
  /** Human-readable reason in Chinese (brief, ≤50 chars). */
  reason: string
  /**
   * When true, the AI review could not produce a deterministic decision
   * (e.g. parse failure). The plugin should fall back to human approval
   * instead of hard-denying. Never set together with approve=true.
   */
  fallback?: boolean
}

/** Where one review record's verdict came from. */
export type ReviewSource = 'ai' | 'human' | 'system'

/**
 * One review record: what was reviewed, how it was decided, and why.
 *
 * The plugin stores these itself (never as DSH sessions), so a session's
 * review trail survives independently of the session log and can be cleared
 * on its own.
 */
export interface ReviewRecord {
  /** Stable id of this record. */
  id: string
  /** Epoch milliseconds when the review settled. */
  time: number
  /** The session whose tool call was reviewed. */
  sessionId: string
  /** The reviewed tool's name. */
  tool: string
  /** The reviewed tool's arguments, as JSON text (truncated). */
  arguments: string
  /** Whether the call was allowed to run. */
  approve: boolean
  /** Whether the AI review could not decide and the path fell back. */
  fallback: boolean
  /** The reason shown with the verdict. */
  reason: string
  /** Who produced the verdict. */
  source: ReviewSource
  /** The provider the review request used, when known. */
  provider?: string | undefined
  /** The model the review request used, when known. */
  model?: string | undefined
  /** How long the review took, in milliseconds. */
  durationMs: number
  /**
   * Debug detail for failed reviews: the exact request and whatever the model
   * produced (reasoning included). Absent on settled reviews — only the
   * error paths carry it, so operators can reconstruct a failure.
   */
  error?: {
    /** The model route the request targeted (raw configured values, before resolution). */
    provider?: string | undefined
    model?: string | undefined
    /** Request parameters as sent to the llm service. */
    temperature?: number | undefined
    maxTokens?: number | undefined
    /** The system message the request carried. */
    system?: string | undefined
    /** The full review prompt that was (or would have been) sent. */
    prompt?: string | undefined
    /** The model's reasoning text, empty when the stream carried none. */
    thinking?: string | undefined
    /** The model's answer text, empty when the request produced none. */
    response?: string | undefined
    /** The failure diagnostic (route error, finish reason detail, or thrown error). */
    failure?: string | undefined
  } | undefined
}
