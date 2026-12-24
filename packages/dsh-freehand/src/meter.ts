/**
 * Slim FreeHand turn status-line plugin built on top of `dsh`'s built-in `ctx.tokenMeter`.
 *
 * `dsh-token-meter` owns context pressure & window; this plugin adds cumulative
 * token/USD cost accounting and injects `[harness] turn N | context ...` via
 * `ctx.freehand.addNote()` (or `agent/pre-step` when running standalone).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import {
  FreeHandConfigSchema,
  resolveFreeHandConfig,
  type FreeHandConfig,
  type FreeHandService,
  type FreeHandSessionMeta,
  type ModelPricing,
} from './types.ts'

const perM = (inp: number, cached: number, write: number, out: number): ModelPricing => ({
  input: inp / 1e6,
  cachedInput: cached / 1e6,
  cacheWrite: write / 1e6,
  output: out / 1e6,
})

/** Built-in USD-per-token pricing table (overridable via `config.pricingPerToken`). */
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

/** Account one disjoint `dsh` `TokenUsage` record into `meta`. */
export function accountTokenUsage(
  meta: Pick<
    FreeHandSessionMeta,
    'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'lastContextTokens' | 'costUsd' | 'costKnown' | 'model'
  >,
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
  meta.costUsd += uncached * rates.input + cachedRead * rates.cachedInput + cacheWrite * (rates.cacheWrite ?? rates.input) + output * rates.output
}

/** Format `[harness] turn N | context X / W tokens | total in I (cached C) out O | $C.CC | M.M min elapsed`. */
export function formatFreeHandStatusLine(
  meta: Pick<
    FreeHandSessionMeta,
    'turn' | 'lastContextTokens' | 'contextWindow' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'costUsd' | 'costKnown' | 't0'
  >,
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

interface MeterState {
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
  lastSeq: number
  pendingLine?: string
}

export const name = 'freehand-meter'
export const inject = ['agents', 'sessions']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  const resolved = resolveFreeHandConfig(config)
  const states = new Map<SessionId, MeterState>()
  const getFreeHand = () => ctx.get('freehand' as never) as FreeHandService | undefined
  const getTokenMeter = () => ctx.get('tokenMeter' as never) as TokenMeter | undefined

  const getOrCreate = (sessionId: SessionId): MeterState => {
    let s = states.get(sessionId)
    if (s) return s
    const fh = getFreeHand()?.getSession(sessionId)?.meta
    s = {
      turn: fh?.turn ?? 0,
      inputTokens: fh?.inputTokens ?? 0,
      cachedTokens: fh?.cachedTokens ?? 0,
      cacheWriteTokens: fh?.cacheWriteTokens ?? 0,
      outputTokens: fh?.outputTokens ?? 0,
      lastContextTokens: fh?.lastContextTokens ?? 0,
      ...(resolved.contextWindow ?? fh?.contextWindow ? { contextWindow: resolved.contextWindow ?? fh?.contextWindow } : {}),
      costUsd: fh?.costUsd ?? 0,
      costKnown: fh?.costKnown ?? true,
      t0: fh?.t0 ?? Date.now(),
      lastSeq: -1,
    }
    states.set(sessionId, s)
    return s
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const s = getOrCreate(session.id)
    if (event.seq <= s.lastSeq) return
    s.lastSeq = event.seq

    if (event.type === 'assistant/message') {
      s.turn += 1
      s.model = event.data.message.source.model
      if (event.data.usage) {
        accountTokenUsage(s, event.data.usage, s.model, resolved.pricingPerToken)
      }
      // Prefer built-in dsh-token-meter for authoritative context pressure & window when mounted.
      const pressure = getTokenMeter()?.contextPressure(session)
      if (pressure?.pressureTokens !== undefined) s.lastContextTokens = pressure.pressureTokens
      if (resolved.contextWindow === undefined && pressure?.contextWindow !== undefined) {
        s.contextWindow = pressure.contextWindow
      }
      const fhMeta = getFreeHand()?.getSession(session.id)?.meta
      if (fhMeta) Object.assign(fhMeta, {
        inputTokens: s.inputTokens,
        cachedTokens: s.cachedTokens,
        cacheWriteTokens: s.cacheWriteTokens,
        outputTokens: s.outputTokens,
        lastContextTokens: s.lastContextTokens,
        costUsd: s.costUsd,
        costKnown: s.costKnown,
        ...(s.contextWindow !== undefined ? { contextWindow: s.contextWindow } : {}),
      })
      return
    }

    if (event.type === 'step/end' && resolved.statusLine && s.turn > 0) {
      const line = formatFreeHandStatusLine(s, {
        ...(resolved.contextWindow !== undefined ? { contextWindowOverride: resolved.contextWindow } : {}),
      })
      const freehand = getFreeHand()
      if (freehand) freehand.addNote(session.id, line, { stepEndSeq: event.seq })
      else s.pendingLine = line
    }
  })

  ctx.on('agent/pre-step', async ({ agent }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter' || getFreeHand()) return decision
    const s = states.get(agent.session.id)
    if (!s?.pendingLine) return decision
    const text = s.pendingLine
    s.pendingLine = undefined
    return {
      ...decision,
      messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), ...decision.messages],
    }
  })

  ctx.on('agent/disposed', ({ agent }) => { states.delete(agent.session.id) })
}
