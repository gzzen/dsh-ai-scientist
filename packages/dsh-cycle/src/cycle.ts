import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@dsh-ai-scientist/dsh-freehand/context'
import { writeJsonAtomic } from '@dsh-ai-scientist/dsh-freehand/transcript'
import { buildCyclePrompt, FINISH_TOOL, type CycleState } from './prompt.ts'

export interface CycleConfig {
  maxCycles?: number
  cyclePrompt?: string
}

type Status = 'running' | 'completed' | 'failed' | 'cancelled'
interface Manifest {
  runId: string
  maxCycles: number
  status: Status
  cycles: { cycle: number; sessionId: SessionId; status: Status }[]
  stopReason?: typeof FINISH_TOOL | 'max_cycles' | 'failed' | 'cancelled'
}

async function runCycle(ctx: Context, sessionId: SessionId, prompt: ReturnType<typeof buildCyclePrompt>, signal?: AbortSignal) {
  let finished = false
  const handle = await ctx.agents.create({
    sessionId,
    signal,
    meta: { cwd: process.cwd() },
    agentOptions: ctx.agentDefaultModel.currentSelection(),
    setup(scope) {
      installModelSelection(scope)
      scope.systemPrompt.section({
        name: 'cycle',
        order: scope.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
        text: prompt.system,
      })
      scope.tools.register(defineTool({
        name: FINISH_TOOL,
        host: 'independent',
        description: 'End the overall run after your final response.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_, text) => [{ type: 'text', text }],
        },
        async execute() {
          finished = true
          return 'No further cycles will run. Provide your final response now.'
        },
      }))
    },
  })
  const { agent } = handle
  const cancel = () => agent.cancel({ kind: 'user' })
  try {
    signal?.throwIfAborted()
    signal?.addEventListener('abort', cancel, { once: true })
    let reply = ''
    let reason: TurnEndReason | undefined
    let failure: unknown
    agent.ctx.on('agent/error', ({ error }) => { failure = error })
    agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return
      if (event.type === 'turn/start') {
        reason = undefined
        reply = ''
      }
      if (event.type === 'assistant/message') reply = extractTextContent(event.data.message.content)
      if (event.type === 'turn/end') reason = event.data.reason
    })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: prompt.user }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    // On shutdown the registry already drains and closes the session during teardown.
    signal?.throwIfAborted()
    if (!await ctx.sessions.flush(agent.session)) throw new Error('Session persistence is unavailable')
    if (reason?.kind === 'aborted') throw new DOMException('Cycle cancelled', 'AbortError')
    if (reason?.kind === 'error') throw new Error(`${reason.error.code}: ${reason.error.message}`)
    if (failure !== undefined) throw failure
    if (reason?.kind !== 'completed') throw new Error(`Cycle ${reason?.kind ?? 'missing a terminal turn'}`)
    return { reply, finished }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await handle.dispose()
  }
}

export async function runCycles(ctx: Context, task: string, config: CycleConfig = {}, signal?: AbortSignal) {
  const maxCycles = config.maxCycles ?? 3
  if (!Number.isSafeInteger(maxCycles) || maxCycles < 1) throw new Error('--max-cycles must be a positive integer')
  if (!task.trim()) throw new Error('A task is required')
  const runId = `run-${randomUUID()}`
  const state: CycleState = { runId, cycle: 0, maxCycles, task }
  const manifest: Manifest = { runId, maxCycles, status: 'running', cycles: [] }
  const path = dshHomePath('cycles', runId, 'manifest.json')
  console.error(`Run ${runId}`)

  while (true) {
    const cycle = ++state.cycle
    const sessionId = brandString<SessionId>(`${runId}-cycle-${cycle}`)
    const entry: Manifest['cycles'][number] = { cycle, sessionId, status: 'running' }
    manifest.cycles.push(entry)
    writeJsonAtomic(path, manifest)
    try {
      console.error(`Cycle ${cycle}/${maxCycles}: ${dirname(ctx.freehand.transcriptPathFor(sessionId))}`)
      const prompt = buildCyclePrompt(state, config.cyclePrompt)
      const result = await runCycle(ctx, sessionId, prompt, signal)
      signal?.throwIfAborted()
      state.previousReply = result.reply
      entry.status = 'completed'
      if (result.finished || cycle === maxCycles) {
        manifest.status = 'completed'
        manifest.stopReason = result.finished ? FINISH_TOOL : 'max_cycles'
        return result.reply
      }
    } catch (error) {
      const cancelled = signal?.aborted || (error instanceof Error && error.name === 'AbortError')
      const status = cancelled ? 'cancelled' : 'failed'
      entry.status = status
      manifest.status = status
      manifest.stopReason = status
      throw error
    } finally {
      writeJsonAtomic(path, manifest)
    }
  }
}
