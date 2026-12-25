import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from './context.ts'
import {
  FreeHandConfigSchema,
  createMeterCounters,
  resolveFreeHandConfig,
  type FreeHandConfig,
  type MeterCounters,
  type ModelPricing,
} from './types.ts'

const perM = (inp: number, cached: number, write: number, out: number): ModelPricing => ({
  input: inp / 1e6,
  cachedInput: cached / 1e6,
  cacheWrite: write / 1e6,
  output: out / 1e6,
})

export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  'deepseek-chat': perM(0.28, 0.028, 0.28, 0.42),
  'deepseek-reasoner': perM(0.28, 0.028, 0.28, 0.42),
  'deepseek-flash': perM(0.28, 0.028, 0.28, 0.42),
  'deepseek-v4-pro': perM(0.55, 0.14, 0.55, 2.19),
  'gpt-4o': perM(2.5, 1.25, 2.5, 10.0),
  'gpt-5': perM(1.25, 0.125, 1.25, 10.0),
  'claude-sonnet-4': perM(3.0, 0.3, 3.75, 15.0),
  'claude-opus-4': perM(15.0, 1.5, 18.75, 75.0),
  'gemini-2.5-pro': perM(1.25, 0.3125, 1.25, 10.0),
}

export function lookupModelPricing(
  model: string | undefined,
  overrides?: Record<string, ModelPricing>,
): ModelPricing | undefined {
  if (!model) return undefined
  const norm = model.trim().toLowerCase()
  for (const table of [overrides, DEFAULT_MODEL_PRICING]) {
    if (!table) continue
    if (table[model]) return table[model]
    if (table[norm]) return table[norm]
    for (const [key, rates] of Object.entries(table)) {
      if (norm.startsWith(key.toLowerCase())) return rates
    }
  }
  return undefined
}

export function accountTokenUsage(
  meta: MeterCounters,
  usage: TokenUsage,
  model?: string,
  overrides?: Record<string, ModelPricing>,
): void {
  const uncached = Math.max(0, usage.inputTokens || 0)
  const cachedRead = Math.max(0, usage.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  const output = Math.max(0, usage.outputTokens || 0)
  const prompt = uncached + cachedRead + cacheWrite

  meta.lastContextTokens = prompt
  meta.inputTokens += prompt
  meta.cachedTokens += cachedRead
  meta.cacheWriteTokens += cacheWrite
  meta.outputTokens += output

  const rates = lookupModelPricing(model ?? meta.model, overrides)
  if (!rates) {
    meta.costKnown = false
    return
  }
  meta.costUsd += uncached * rates.input
    + cachedRead * rates.cachedInput
    + cacheWrite * (rates.cacheWrite ?? rates.input)
    + output * rates.output
}

export function formatFreeHandStatusLine(
  meta: MeterCounters,
  options: { nowMs?: number; contextWindowOverride?: number } = {},
): string {
  const elapsedMin = Math.max(0, ((options.nowMs ?? Date.now()) - meta.t0) / 60_000)
  const win = options.contextWindowOverride ?? meta.contextWindow
  const winStr = win ? ` / ${Math.trunc(win).toLocaleString('en-US')}` : ''
  const costStr = meta.costKnown ? ` | $${meta.costUsd.toFixed(2)}` : ''
  return (
    `[harness] turn ${meta.turn}`
    + ` | context ${meta.lastContextTokens.toLocaleString('en-US')}${winStr} tokens`
    + ` | total in ${meta.inputTokens.toLocaleString('en-US')}`
    + ` (cached ${meta.cachedTokens.toLocaleString('en-US')})`
    + ` out ${meta.outputTokens.toLocaleString('en-US')}${costStr}`
    + ` | ${elapsedMin.toFixed(1)} min elapsed`
  )
}

export const name = 'freehand-meter'
export const inject = ['agents', 'sessions']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  const resolved = resolveFreeHandConfig(config)
  const local = new Map<SessionId, { meta: MeterCounters; pendingLine?: string }>()
  const lastSeq = new Map<SessionId, number>()

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.seq <= (lastSeq.get(session.id) ?? -1)) return
    lastSeq.set(session.id, event.seq)

    const freehand = ctx.get('freehand')
    const getMeta = (): MeterCounters => {
      if (freehand) return freehand.ensureSession(session.id).meta
      let entry = local.get(session.id)
      if (!entry) {
        entry = { meta: createMeterCounters(resolved.contextWindow) }
        local.set(session.id, entry)
      }
      return entry.meta
    }

    if (event.type === 'assistant/message') {
      const meta = getMeta()
      // context.ts owns meta.turn when mounted; standalone mode increments it here.
      if (!freehand) meta.turn += 1
      meta.model = event.data.message.source.model
      if (event.data.usage) {
        accountTokenUsage(meta, event.data.usage, meta.model, resolved.pricingPerToken)
      }
      const pressure = ctx.get('tokenMeter')?.contextPressure(session)
      if (pressure?.pressureTokens !== undefined) meta.lastContextTokens = pressure.pressureTokens
      if (resolved.contextWindow === undefined && pressure?.contextWindow !== undefined) {
        meta.contextWindow = pressure.contextWindow
      }
      return
    }

    if (event.type === 'step/end' && resolved.statusLine) {
      const meta = getMeta()
      if (meta.turn <= 0) return
      const line = formatFreeHandStatusLine(meta, {
        ...(resolved.contextWindow !== undefined ? { contextWindowOverride: resolved.contextWindow } : {}),
      })
      if (freehand) {
        freehand.addNote(session.id, line, { stepEndSeq: event.seq })
      } else {
        const entry = local.get(session.id)
        if (entry) entry.pendingLine = line
      }
    }
  })

  if (resolved.statusLine) {
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || ctx.get('freehand')) return decision
      const entry = local.get(agent.session.id)
      if (!entry?.pendingLine) return decision
      const text = entry.pendingLine
      entry.pendingLine = undefined
      return {
        ...decision,
        messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), ...decision.messages],
      }
    })
  }

  ctx.on('agent/disposed', ({ agent }) => {
    local.delete(agent.session.id)
    lastSeq.delete(agent.session.id)
  })
}
