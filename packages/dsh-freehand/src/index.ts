/**
 * `@dsh-ai-scientist/dsh-freehand` — Minimal non-built-in FreeHand plugins for `dsh`.
 *
 * Uses `dsh`'s built-in prompt (`dsh-system-prompt` / `dsh-persona`), bash tool
 * (`dsh-tool-bash` + `dsh-bash-local` + `dsh-shell-env`), and `dsh-token-meter`,
 * adding only the pieces `dsh` doesn't ship out of the box:
 * 1. `freehand-context` — editable `transcript.json`, SHA-256 adoption, `llm/stream` swap, 400 rollback.
 * 2. `freehand-meter` — cost tracking & `[harness] turn ...` line over `ctx.tokenMeter`.
 * 3. `freehand-workdir` — per-task `<sessionDir>/work` directory via `ctx.workingDirectory`.
 */

import type { Context } from '@deepseek-ai/cordis'
import FreeHandContextService from './context.ts'
import * as freehandMeter from './meter.ts'
import * as freehandWorkdir from './workdir.ts'
import { FreeHandConfigSchema, type FreeHandConfig } from './types.ts'

export { FreeHandContextService, isTranscriptRejectionFailure, emergencyTrimItems } from './context.ts'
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
export const inject = ['agents', 'llm', 'sessions']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  ctx.plugin(FreeHandContextService, config)
  ctx.plugin(freehandMeter, config)
  ctx.inject(['workingDirectory'], (wdCtx) => {
    wdCtx.plugin(freehandWorkdir)
  })
}
