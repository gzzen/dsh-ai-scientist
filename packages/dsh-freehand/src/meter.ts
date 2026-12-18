/**
 * FreeHand resource meter: disjoint token accounting, USD cost estimation,
 * and exact `[harness] turn ...` status line formatting.
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { FreeHandSessionMeta, ModelPricing } from './types.ts'

function perMillion(inp: number, cached: number, write: number, out: number): ModelPricing {
  return {
    input: inp / 1e6,
    cachedInput: cached / 1e6,
    cacheWrite: write / 1e6,
    output: out / 1e6,
  }
}

/**
 * Built-in USD-per-token pricing table (overridable via `config.pricingPerToken`).
 * Unknown models omit the cost segment instead of guessing.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  // DeepSeek official API models
  'deepseek-chat': perMillion(0.28, 0.028, 0.28, 0.42),
  'deepseek-reasoner': perMillion(0.28, 0.028, 0.28, 0.42),
  'deepseek-flash': perMillion(0.28, 0.028, 0.28, 0.42),
  'deepseek-v4-pro': perMillion(0.55, 0.14, 0.55, 2.19),
  // Common OpenAI / Anthropic / Gemini models (for llm-pi-ai multi-provider runs)
  'gpt-4o': perMillion(2.5, 1.25, 2.5, 10.0),
  'gpt-5': perMillion(1.25, 0.125, 1.25, 10.0),
  'claude-sonnet-4': perMillion(3.0, 0.3, 3.75, 15.0),
  'claude-opus-4': perMillion(15.0, 1.5, 18.75, 75.0),
  'gemini-2.5-pro': perMillion(1.25, 0.3125, 1.25, 10.0),
}

/** Resolve per-token pricing for a model id, checking user overrides then built-ins. */
export function lookupModelPricing(
  model: string | undefined,
  overrides?: Record<string, ModelPricing>,
): ModelPricing | undefined {
  if (!model) return undefined
  const normalized = model.trim().toLowerCase()
  const lookupIn = (table?: Record<string, ModelPricing>): ModelPricing | undefined => {
    if (!table) return undefined
    if (table[model]) return table[model]
    if (table[normalized]) return table[normalized]
    // Prefix match (e.g. `claude-sonnet-4-20250514` -> `claude-sonnet-4`)
    for (const [key, rates] of Object.entries(table)) {
      if (normalized.startsWith(key.toLowerCase())) return rates
    }
    return undefined
  }
  return lookupIn(overrides) ?? lookupIn(DEFAULT_MODEL_PRICING)
}

/**
 * Update cumulative session token and cost counters from one `dsh` `TokenUsage` record.
 *
 * Note: `dsh` `TokenUsage` counts are DISJOINT — `inputTokens` is uncached input only,
 * and `cacheReadTokens` / `cacheWriteTokens` are reported separately.
 */
export function accountTokenUsage(
  meta: FreeHandSessionMeta,
  usage: TokenUsage,
  model?: string,
  pricingOverrides?: Record<string, ModelPricing>,
): void {
  const uncached = Math.max(0, usage.inputTokens || 0)
  const cachedRead = Math.max(0, usage.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  const output = Math.max(0, usage.outputTokens || 0)

  const totalPrompt = uncached + cachedRead + cacheWrite
  meta.lastContextTokens = totalPrompt
  meta.inputTokens += totalPrompt
  meta.cachedTokens += cachedRead
  meta.cacheWriteTokens += cacheWrite
  meta.outputTokens += output

  const effectiveModel = model ?? meta.model
  const rates = lookupModelPricing(effectiveModel, pricingOverrides)
  if (!rates) {
    meta.costKnown = false
    return
  }
  const writeRate = rates.cacheWrite ?? rates.input
  const deltaUsd =
    uncached * rates.input
    + cachedRead * rates.cachedInput
    + cacheWrite * writeRate
    + output * rates.output
  meta.costUsd += deltaUsd
}

/**
 * Format the exact FreeHand turn status line:
 * `[harness] turn N | context X / W tokens | total in I (cached C) out O | $C.CC | M.M min elapsed`
 */
export function formatFreeHandStatusLine(
  meta: FreeHandSessionMeta,
  options: { nowMs?: number; contextWindowOverride?: number } = {},
): string {
  const nowMs = options.nowMs ?? Date.now()
  const elapsedMin = Math.max(0, (nowMs - meta.t0) / 60_000)
  const window = options.contextWindowOverride ?? meta.contextWindow
  const windowStr = window ? ` / ${Math.trunc(window).toLocaleString('en-US')}` : ''
  const costStr = meta.costKnown ? ` | $${meta.costUsd.toFixed(2)}` : ''

  return (
    `[harness] turn ${meta.turn}`
    + ` | context ${meta.lastContextTokens.toLocaleString('en-US')}${windowStr} tokens`
    + ` | total in ${meta.inputTokens.toLocaleString('en-US')}`
    + ` (cached ${meta.cachedTokens.toLocaleString('en-US')})`
    + ` out ${meta.outputTokens.toLocaleString('en-US')}`
    + `${costStr}`
    + ` | ${elapsedMin.toFixed(1)} min elapsed`
  )
}
