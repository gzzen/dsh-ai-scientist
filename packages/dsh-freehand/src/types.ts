import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionId } from '@deepseek-ai/dsh-session'

export interface ModelPricing {
  input: number
  cachedInput: number
  cacheWrite?: number
  output: number
}

export interface FreeHandConfig {
  sessionRoot?: string
  workdir?: string
  statusLine?: boolean
  overflowFallback?: boolean
  contextWindow?: number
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
  statusLine: z.boolean().default(true),
  overflowFallback: z.boolean().default(true),
  contextWindow: z.number().step(1).min(1),
  pricingPerToken: z.dict(modelPricingSchema),
})

export type ResolvedFreeHandConfig = FreeHandConfig & {
  readonly sessionRoot: string
  readonly statusLine: boolean
  readonly overflowFallback: boolean
}

export function resolveSessionRoot(configured?: string): string {
  const raw = configured || process.env.FREEHAND_SESSION_ROOT
  return raw ? resolve(raw) : dshHomePath('freehand-sessions')
}

export function resolveFreeHandConfig(config: FreeHandConfig = {}): ResolvedFreeHandConfig {
  return {
    ...config,
    sessionRoot: resolveSessionRoot(config.sessionRoot),
    ...(config.workdir !== undefined ? { workdir: resolve(config.workdir) } : {}),
    statusLine: config.statusLine ?? true,
    overflowFallback: config.overflowFallback ?? true,
  }
}

export function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function resolveSessionDir(sessionRoot: string, sessionId: string): string {
  return join(sessionRoot, sanitizeSessionId(sessionId))
}

export type FreeHandContentPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; path?: string; data_url?: string; media_type?: string; attachment_id?: string }
  | { type: 'image_url'; image_url: string | { url: string } }
  | { type: 'file'; attachment_id: string; name: string; bytes: number }
  | Record<string, unknown>

export interface FreeHandToolCall {
  id: string
  name: string
  arguments: string
}

export interface FreeHandTranscriptItem {
  role?: 'user' | 'assistant' | 'tool' | 'developer' | 'system'
  type?: string
  content?: string | FreeHandContentPart[]
  reasoning?: string
  tool_calls?: FreeHandToolCall[]
  call_id?: string
  is_error?: boolean
  [key: string]: unknown
}

export interface FreeHandTranscriptFile {
  items: FreeHandTranscriptItem[]
}

export interface MeterCounters {
  turn: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  lastContextTokens: number
  contextWindow?: number
  costUsd: number
  costKnown: boolean
  t0: number
  model?: string
}

export function createMeterCounters(contextWindow?: number): MeterCounters {
  return {
    turn: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    lastContextTokens: 0,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    costUsd: 0,
    costKnown: true,
    t0: Date.now(),
  }
}

export interface FreeHandSessionMeta extends MeterCounters {
  sessionId: string
  elapsedS: number
  transcriptSha: string
  transcriptEdits: number
  transcriptEditPending: boolean
  provider?: string
}

export interface FreeHandSessionState {
  readonly sessionId: SessionId
  readonly dir: string
  readonly transcriptPath: string
  readonly lastGoodPath: string
  readonly metaPath: string
  readonly journalPath: string
  items: FreeHandTranscriptItem[]
  /** Item count at last saveTranscript(), used to keep mid-turn tails on edit adoption. */
  savedLen: number
  savedBytes: number
  /** True once `items` diverges from dsh's raw session log (via edit or harness notes). */
  overrideActive: boolean
  notes: string[]
  meta: FreeHandSessionMeta
  knownImages: Map<string, ImageAttachmentRef>
  lastProcessedSeq: number
  lastStepEndSeq: number
  lastStepEndNoteIndex?: number
}
