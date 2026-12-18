import { describe, expect, it } from 'vitest'
import { accountTokenUsage, formatFreeHandStatusLine, lookupModelPricing } from '../src/meter.ts'
import type { FreeHandSessionMeta } from '../src/types.ts'

function baseMeta(overrides: Partial<FreeHandSessionMeta> = {}): FreeHandSessionMeta {
  return {
    sessionId: 'session-test',
    turn: 0,
    bashCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    lastContextTokens: 0,
    contextWindow: 128_000,
    costUsd: 0,
    costKnown: true,
    t0: 1_000_000,
    elapsedS: 0,
    transcriptSha: '',
    transcriptEdits: 0,
    transcriptEditPending: false,
    model: 'deepseek-flash',
    ...overrides,
  }
}

describe('freehand meter', () => {
  it('accounts disjoint dsh TokenUsage fields and calculates USD cost', () => {
    const meta = baseMeta({ turn: 2 })
    accountTokenUsage(meta, {
      inputTokens: 1_000,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
    }, 'deepseek-flash')

    expect(meta.lastContextTokens).toBe(5_000)
    expect(meta.inputTokens).toBe(5_000)
    expect(meta.cachedTokens).toBe(4_000)
    expect(meta.outputTokens).toBe(500)
    expect(meta.costKnown).toBe(true)
    expect(meta.costUsd).toBeGreaterThan(0)

    const line = formatFreeHandStatusLine(meta, { nowMs: 1_000_000 + 90_000 })
    expect(line).toBe(
      '[harness] turn 2 | context 5,000 / 128,000 tokens | total in 5,000 (cached 4,000) out 500 | $0.00 | 1.5 min elapsed',
    )
  })

  it('omits cost when model pricing is unknown and supports prefix matching + overrides', () => {
    const meta = baseMeta({ turn: 1, model: 'mystery-local-model', contextWindow: undefined })
    accountTokenUsage(meta, { inputTokens: 100, outputTokens: 50 }, 'mystery-local-model')
    expect(meta.costKnown).toBe(false)

    const line = formatFreeHandStatusLine(meta, { nowMs: 1_000_000 + 30_000 })
    expect(line).toBe('[harness] turn 1 | context 100 tokens | total in 100 (cached 0) out 50 | 0.5 min elapsed')

    expect(lookupModelPricing('claude-sonnet-4-20250514')).toBeDefined()
    const custom = lookupModelPricing('mystery-local-model', {
      'mystery-local-model': { input: 1e-6, cachedInput: 0.5e-6, output: 2e-6 },
    })
    expect(custom?.output).toBe(2e-6)
  })
})
