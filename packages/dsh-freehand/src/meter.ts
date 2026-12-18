/**
 * FreeHand resource meter: disjoint token accounting, USD cost estimation,
 * exact `[harness] turn ...` status line formatting, and standalone Cordis plugin.
 *
 * Works both alongside `freehand-context` (delivering the status line via
 * `ctx.freehand.addNote()` and syncing token/cost counters to `.state/meta.json`)
 * and standalone on `dsh-core` without `freehand-context` (injecting the status
 * line via `agent/pre-step`).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import {
  FreeHandConfigSchema,
  resolveFreeHandConfig,
  type FreeHandConfig,
  type FreeHandService,
  type FreeHandSessionMeta,
  type ModelPricing,
} from './types.ts'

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

interface MeterSessionState {
  meta: FreeHandSessionMeta
  lastProcessedSeq: number
  pendingStatusLine?: string
}

function createMeterMeta(sessionId: SessionId, contextWindow?: number): FreeHandSessionMeta {
  return {
    sessionId: String(sessionId),
    turn: 0,
    bashCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    lastContextTokens: 0,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    costUsd: 0,
    costKnown: true,
    t0: Date.now(),
    elapsedS: 0,
    transcriptSha: '',
    transcriptEdits: 0,
    transcriptEditPending: false,
  }
}

function syncMetaToFreeHand(source: FreeHandSessionMeta, target: FreeHandSessionMeta): void {
  target.inputTokens = source.inputTokens
  target.cachedTokens = source.cachedTokens
  target.cacheWriteTokens = source.cacheWriteTokens
  target.outputTokens = source.outputTokens
  target.lastContextTokens = source.lastContextTokens
  target.costUsd = source.costUsd
  target.costKnown = source.costKnown
  if (source.contextWindow !== undefined) target.contextWindow = source.contextWindow
  if (source.provider !== undefined) target.provider = source.provider
  if (source.model !== undefined) target.model = source.model
}

export const name = 'freehand-meter'
export const inject = ['agents', 'sessions']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  const resolved = resolveFreeHandConfig(config)
  const states = new Map<SessionId, MeterSessionState>()

  const getFreeHand = (): FreeHandService | undefined =>
    ctx.get('freehand' as never) as FreeHandService | undefined

  const ensureMeter = (sessionId: SessionId): MeterSessionState => {
    let state = states.get(sessionId)
    if (state) return state

    const freehandState = getFreeHand()?.getSession(sessionId)
    const meta = createMeterMeta(sessionId, resolved.contextWindow)
    if (freehandState) {
      meta.t0 = freehandState.meta.t0
      meta.turn = freehandState.meta.turn
      meta.inputTokens = freehandState.meta.inputTokens
      meta.cachedTokens = freehandState.meta.cachedTokens
      meta.cacheWriteTokens = freehandState.meta.cacheWriteTokens
      meta.outputTokens = freehandState.meta.outputTokens
      meta.lastContextTokens = freehandState.meta.lastContextTokens
      meta.costUsd = freehandState.meta.costUsd
      meta.costKnown = freehandState.meta.costKnown
      if (freehandState.meta.contextWindow !== undefined && resolved.contextWindow === undefined) {
        meta.contextWindow = freehandState.meta.contextWindow
      }
    }

    state = {
      meta,
      lastProcessedSeq: -1,
    }
    states.set(sessionId, state)
    return state
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const state = ensureMeter(session.id)
    if (event.seq <= state.lastProcessedSeq) return
    state.lastProcessedSeq = event.seq

    if (event.type === 'request/context') {
      state.meta.provider = event.data.provider
      state.meta.model = event.data.model
      if (event.data.contextWindow !== undefined && resolved.contextWindow === undefined) {
        state.meta.contextWindow = event.data.contextWindow
      }
      const fhState = getFreeHand()?.getSession(session.id)
      if (fhState) syncMetaToFreeHand(state.meta, fhState.meta)
      return
    }

    if (event.type === 'assistant/message') {
      state.meta.turn += 1
      const msg = event.data.message
      state.meta.provider = msg.source.provider
      state.meta.model = msg.source.model

      if (event.data.usage) {
        accountTokenUsage(state.meta, event.data.usage, msg.source.model, resolved.pricingPerToken)
      }

      const fhState = getFreeHand()?.getSession(session.id)
      if (fhState) syncMetaToFreeHand(state.meta, fhState.meta)
      return
    }

    if (event.type === 'step/end') {
      if (!resolved.statusLine || state.meta.turn <= 0) return
      const line = formatFreeHandStatusLine(state.meta, {
        ...(resolved.contextWindow !== undefined ? { contextWindowOverride: resolved.contextWindow } : {}),
      })

      const freehand = getFreeHand()
      if (freehand) {
        const fhState = freehand.ensureSession(session.id)
        syncMetaToFreeHand(state.meta, fhState.meta)
        freehand.addNote(session.id, line, { stepEndSeq: event.seq })
      } else {
        // Standalone mode (no freehand-context mounted): `session/event` cannot
        // re-enter `session.append()` via `agent.inject()`, so hold the line and
        // attach it in `agent/pre-step` before the next model request.
        state.pendingStatusLine = line
      }
      return
    }
  })

  ctx.on('agent/pre-step', async ({ agent }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter' || getFreeHand()) return decision
    const state = states.get(agent.session.id)
    if (!state?.pendingStatusLine) return decision

    const line = state.pendingStatusLine
    state.pendingStatusLine = undefined
    const statusMsg = createUserMessage({
      content: [{ type: 'text', text: line }],
      source: { kind: 'user' },
    })
    return {
      ...decision,
      messages: [statusMsg, ...decision.messages],
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent.session.id)
  })
}
