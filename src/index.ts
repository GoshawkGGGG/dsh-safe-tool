/**
 * AI command approval plugin for DeepSeek Harness.
 *
 * Intercepts model tool calls via `tools/pre-execute`, asks the configured
 * dsh model whether each one is safe, and allows or denies execution based
 * on the model's decision. The review is the plugin's own model request: no
 * subagent runs, and the review record is the plugin's own data.
 *
 * @module dsh-safe-tool
 */

export { apply, name, inject, Config } from './plugin.ts'
export type { ApprovalConfig, ToolFilterConfig, ReviewDecision, ReviewRecord, ReviewSource } from './types.ts'
