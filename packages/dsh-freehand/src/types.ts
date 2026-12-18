/**
 * Shared types, configuration schema, and session-directory helpers for FreeHand in dsh.
 */

import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Per-token USD pricing rates for a model. */
export interface ModelPricing {
  /** USD per uncached input token. */
  input: number
  /** USD per cached input (cache read) token. */
  cachedInput: number
  /** USD per cache write token (defaults to `input` when omitted). */
  cacheWrite?: number
  /** USD per output token. */
  output: number
}

/** Plugin configuration for `@dsh-ai-scientist/dsh-freehand`. */
export interface FreeHandConfig {
  /** Root directory under which per-session FreeHand folders live. */
  sessionRoot?: string
  /** Working directory for bash commands (defaults to session cwd or process.cwd()). */
  workdir?: string
  /** Default bash command timeout in seconds (1..86400, default 120). */
  bashTimeoutS?: number
  /** Maximum characters kept in bash tool output before middle-truncation (default 40000). */
  toolOutputMaxChars?: number
  /** Require a human-readable `description` argument on bash calls (default false; true for Web UI). */
  requireDescription?: boolean
  /** Append the FreeHand turn/context/token/cost/elapsed status line after each step (default true). */
  statusLine?: boolean
  /** Automatic threshold compaction — OFF by default per FreeHand. */
  autoCompact?: boolean
  /** Last-resort emergency trim only if API reports CONTEXT_WINDOW_EXCEEDED (default true). */
  overflowFallback?: boolean
  /** Optional context window override (in tokens) when the adapter does not advertise one. */
  contextWindow?: number
  /** Optional per-model USD-per-token pricing overrides. */
  pricingPerToken?: Record<string, ModelPricing>
}

const modelPricingSchema: z<ModelPricing> = z.object({
  input: z.number().min(0).required(),
  cachedInput: z.number().min(0).required(),
  cacheWrite: z.number().min(0),
  output: z.number().min(0).required(),
})

export const FreeHandConfigSchema: z<FreeHandConfig> = z.object({
  sessionRoot: z.string(),
  workdir: z.string(),
  bashTimeoutS: z.number().step(1).min(1).max(86400).default(120),
  toolOutputMaxChars: z.number().step(1).min(256).default(40000),
  requireDescription: z.boolean().default(false),
  statusLine: z.boolean().default(true),
  autoCompact: z.boolean().default(false),
  overflowFallback: z.boolean().default(true),
  contextWindow: z.number().step(1).min(1),
  pricingPerToken: z.dict(modelPricingSchema),
})

/** Resolved non-optional configuration defaults. */
export interface ResolvedFreeHandConfig {
  readonly sessionRoot: string
  readonly workdir?: string
  readonly bashTimeoutS: number
  readonly toolOutputMaxChars: number
  readonly requireDescription: boolean
  readonly statusLine: boolean
  readonly autoCompact: boolean
  readonly overflowFallback: boolean
  readonly contextWindow?: number
  readonly pricingPerToken?: Record<string, ModelPricing>
}

export function resolveFreeHandConfig(config: FreeHandConfig = {}): ResolvedFreeHandConfig {
  const sessionRoot = config.sessionRoot
    ? resolve(config.sessionRoot)
    : process.env.FREEHAND_SESSION_ROOT
      ? resolve(process.env.FREEHAND_SESSION_ROOT)
      : join(resolveDshHome(), 'freehand-sessions')
  return {
    sessionRoot,
    ...(config.workdir !== undefined ? { workdir: resolve(config.workdir) } : {}),
    bashTimeoutS: config.bashTimeoutS ?? 120,
    toolOutputMaxChars: config.toolOutputMaxChars ?? 40000,
    requireDescription: config.requireDescription ?? false,
    statusLine: config.statusLine ?? true,
    autoCompact: config.autoCompact ?? false,
    overflowFallback: config.overflowFallback ?? true,
    ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
    ...(config.pricingPerToken !== undefined ? { pricingPerToken: config.pricingPerToken } : {}),
  }
}

/** Sanitize a SessionId into a safe single directory component. */
export function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/** Resolve the per-session FreeHand directory (`transcript.json`, `.state/`, `log/`). */
export function resolveSessionDir(sessionRoot: string, sessionId: string): string {
  return join(sessionRoot, sanitizeSessionId(sessionId))
}

/** A single content part inside an editable `transcript.json` item. */
export type FreeHandContentPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; path?: string; data_url?: string; media_type?: string; attachment_id?: string }
  | { type: 'image_url'; image_url: string | { url: string } }
  | { type: 'input_image'; image_url: string }
  | Record<string, unknown>

/** A tool call entry inside an editable assistant item. */
export interface FreeHandToolCall {
  id: string
  name: string
  arguments: string
}

/** One item inside FreeHand's editable `transcript.json`. */
export interface FreeHandTranscriptItem {
  role?: 'user' | 'assistant' | 'tool' | 'developer' | 'system'
  type?: string
  content?: string | FreeHandContentPart[]
  reasoning?: string
  tool_calls?: FreeHandToolCall[]
  call_id?: string
  name?: string
  output?: string
  arguments?: string
  is_error?: boolean
  [key: string]: unknown
}

/** Top-level JSON structure of `transcript.json`. */
export interface FreeHandTranscriptFile {
  items: FreeHandTranscriptItem[]
}

/** Durable session counters & metadata persisted in `.state/meta.json`. */
export interface FreeHandSessionMeta {
  sessionId: string
  turn: number
  bashCalls: number
  toolCalls: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  lastContextTokens: number
  contextWindow?: number
  costUsd: number
  costKnown: boolean
  t0: number
  elapsedS: number
  transcriptSha: string
  transcriptEdits: number
  transcriptEditPending: boolean
  model?: string
  provider?: string
}

/** Live runtime state tracked per FreeHand session. */
export interface FreeHandSessionState {
  readonly sessionId: SessionId
  readonly dir: string
  readonly stateDir: string
  readonly logDir: string
  readonly outDir: string
  readonly transcriptPath: string
  readonly lastGoodPath: string
  readonly metaPath: string
  readonly journalPath: string
  /** Current authoritative model-facing items (excluding system prompt at index 0). */
  items: FreeHandTranscriptItem[]
  /** Number of items written during the last saveTranscript(), used to preserve mid-turn tails. */
  savedLen: number
  /** Byte length of the last saved transcript.json. */
  savedBytes: number
  /** SHA-256 hex digest of the last saved/loaded transcript.json bytes. */
  transcriptSha: string
  /** True after an edit is adopted until an LLM call succeeds with it. */
  editedPending: boolean
  /** True once the model (or user) has ever edited transcript.json or injected image/harness notes. */
  overrideActive: boolean
  /** Pending harness notes to flush into the transcript before the next call. */
  notes: string[]
  /** Sequential counter of bash calls within the current turn (for tNNN_cK.txt naming). */
  turnCallIndex: number
  /** Session counters & cost/timing metadata. */
  meta: FreeHandSessionMeta
  /** Latest converted dsh Message[] cache when overrideActive is true (populated before llm/stream). */
  pendingMessages?: Message[]
  /** Last processed dsh Session event sequence number. */
  lastProcessedSeq: number
  /** Seq of the most recent `step/end` handled by freehand-context (for order-independent addNote). */
  lastStepEndSeq: number
  /** Index in `items` of the harness note item flushed at `lastStepEndSeq`, if any. */
  lastStepEndNoteIndex?: number
}

/** Service exposed on `ctx.freehand` for sibling FreeHand plugins and tests. */
export interface FreeHandService {
  readonly config: ResolvedFreeHandConfig
  /** Ensure and return the live state for a session. */
  ensureSession(sessionId: SessionId): FreeHandSessionState
  /** Return live state if initialized. */
  getSession(sessionId: SessionId): FreeHandSessionState | undefined
  /** Resolve the transcript.json path for a session (creating no files if absent). */
  transcriptPathFor(sessionId?: SessionId): string
  /** Allocate the next output log file path (`log/outputs/tNNN_cK.txt`) for a session. */
  nextOutputPath(sessionId: SessionId): string
  /**
   * Append a harness note to a session's editable transcript.
   * Order-independent around `step/end`: if `stepEndSeq` matches the `step/end`
   * already flushed by `freehand-context`, merges into that step's harness note
   * and re-saves `transcript.json` immediately; otherwise queues for the next flush.
   */
  addNote(sessionId: SessionId, text: string, options?: { stepEndSeq?: number }): void
  /** Append a structured JSONL entry to the session's `log/journal.jsonl`. */
  journal(state: FreeHandSessionState, kind: string, fields?: Record<string, unknown>): void
  /** Format the FreeHand status line for a session's current counters. */
  formatStatusLine(state: FreeHandSessionState): string
}
