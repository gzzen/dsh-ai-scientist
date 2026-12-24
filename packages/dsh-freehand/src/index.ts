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
