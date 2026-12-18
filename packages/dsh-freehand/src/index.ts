/**
 * `@dsh-ai-scientist/dsh-freehand` — Composite FreeHand plugin for DeepSeek Harness (`dsh`).
 *
 * Mounts all four FreeHand primitives in one composable Cordis plugin:
 * 1. `freehand-context` — editable `transcript.json`, SHA-256 edit adoption,
 *    `llm/stream` projection, API-rejection rollback, and turn meter.
 * 2. `freehand-prompt` — minimal ~200-word descriptive runtime prompt.
 * 3. `freehand-bash` — single `bash` tool with model-set `timeout_s`, detached
 *    process-group control, full output spill files, and middle-truncation.
 */

import type { Context } from '@deepseek-ai/cordis'
import * as freehandBash from './bash.ts'
import FreeHandContextService from './context.ts'
import * as freehandMeter from './meter.ts'
import * as freehandPrompt from './prompt.ts'
import { FreeHandConfigSchema, type FreeHandConfig } from './types.ts'

export { FreeHandContextService, isTranscriptRejectionFailure, emergencyTrimItems } from './context.ts'
export { executeBashCommand, truncateMiddle } from './bash.ts'
export type { BashExecutionOptions, BashExecutionResult } from './bash.ts'
export { FREEHAND_IMAGE_PART_EXAMPLE, FREEHAND_PROMPT_TEMPLATE, renderFreeHandPrompt } from './prompt.ts'
export {
  DEFAULT_MODEL_PRICING,
  accountTokenUsage,
  formatFreeHandStatusLine,
  lookupModelPricing,
} from './meter.ts'
export {
  detectImageMediaType,
  dshMessageToTranscriptItem,
  estimateItemTokens,
  parseTranscriptBytes,
  sha256,
  transcriptItemsToDshMessages,
  writeJsonAtomic,
} from './transcript.ts'
export * from './types.ts'

export const name = 'freehand'
export const inject = ['agents', 'llm', 'sessions', 'systemPrompt', 'tools']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  ctx.plugin(FreeHandContextService, config)
  ctx.plugin(freehandMeter, config)
  ctx.plugin(freehandPrompt, config)
  ctx.plugin(freehandBash, config)
}
