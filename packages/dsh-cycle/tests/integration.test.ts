import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import {
  bashCall, createTestHarness, errorReply, textReply, toolCall, type ScriptedResponder,
} from '../../dsh-freehand/tests/harness.ts'
import * as Cycle from '../src/index.ts'
import { runCycles } from '../src/cycle.ts'
import { buildCyclePrompt } from '../src/prompt.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function readJson(...parts: string[]) {
  return JSON.parse(readFileSync(join(...parts), 'utf8'))
}

async function harness(respond: ScriptedResponder) {
  const fixture = await createTestHarness(respond, { withWorkdir: true })
  const { ctx, root } = fixture
  vi.stubEnv('DSH_HOME', root)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await ctx.plugin(AgentDefaultModel, { provider: 'fake', model: 'deepseek-flash' })
  const agents: Agent[] = []
  ctx.on('agent/created', ({ agent }) => {
    agents.push(agent)
    return undefined
  })
  function manifest() {
    const runs = readdirSync(join(root, 'cycles'))
    expect(runs).toHaveLength(1)
    return readJson(root, 'cycles', runs[0]!, 'manifest.json')
  }
  function cli(args: string[]) {
    return new Promise<number>(exit => {
      provideCmdline(ctx, {
        args, exit,
        ready: { onReady(listener) { listener(); return () => {} } },
      })
      ctx.plugin(Cycle, { maxCycles: 4 })
    })
  }
  return { ...fixture, agents, manifest, cli }
}

describe('FreeHand cycles', () => {
  it('runs three fresh sessions, handing off only the latest answer as user text', async () => {
    const snapshots: unknown[] = []
    const { ctx, adapter, agents, manifest, sessionRoot } = await harness((_, index) => {
      snapshots.push(manifest())
      return textReply(`answer-${index + 1}`)
    })
    expect(await runCycles(ctx, 'original question', { cyclePrompt: 'Check the numbers.' })).toBe('answer-3')
    const { runId } = manifest()
    expect(manifest()).toEqual({
      runId, maxCycles: 3, status: 'completed', stopReason: 'max_cycles',
      cycles: [1, 2, 3].map(cycle => ({ cycle, sessionId: `${runId}-cycle-${cycle}`, status: 'completed' })),
    })
    expect(agents).toHaveLength(3)
    expect(adapter.requests).toHaveLength(3)
    for (const [index, agent] of agents.entries()) {
      const cycle = index + 1
      const dir = join(sessionRoot, agent.session.id)
      expect(snapshots[index]).toMatchObject({
        status: 'running',
        cycles: expect.arrayContaining([{ cycle, sessionId: agent.session.id, status: 'running' }]),
      })
      expect(existsSync(join(dir, 'work'))).toBe(true)
      expect(readJson(dir, '.state/meta.json')).toMatchObject({ turn: 1, inputTokens: 100, outputTokens: 20 })
      const transcript = readJson(dir, 'transcript.json')
      expect(transcript.items.filter((item: { role: string }) => item.role === 'assistant'))
        .toMatchObject([{ content: `answer-${cycle}` }])
      const request = adapter.requests[index]!
      const system = request.messages.filter(m => m.role === 'system').map(m => extractTextContent(m.content)).join('\n')
      expect(system).toContain(join(dir, 'transcript.json'))
      expect(system).toContain(`cycle ${cycle} of 3`)
      expect(system).toContain('Check the numbers.')
      expect(system).toContain('finish_run')
      expect(system).not.toContain('answer-')
      const input = request.messages.filter(m => m.role === 'user').map(m => extractTextContent(m.content))
      expect(input).toContain('Original task\noriginal question' + (index ? `\n\nPrevious cycle report\nanswer-${index}` : ''))
      expect(JSON.stringify(request.messages)).not.toContain('[harness]')
      expect(ctx.agents.get(agent.id)).toBeUndefined()
      expect(ctx.sessions.get(agent.session.id)).toBeUndefined()
      expect(ctx.freehand.getSession(agent.session.id)).toBeUndefined()
      expect(ctx.tools.get('finish_run', agent)).toBeUndefined()
      expect((await ctx.systemPrompt.assemble({ scope: agent })).sections.map(s => s.name)).not.toContain('cycle')
    }
    expect(JSON.stringify(adapter.requests[2]!.messages)).not.toContain('answer-1')
  })

  it('keeps multiple bash steps in one cycle and respects the CLI override', async () => {
    const { cli, adapter, agents, sessionRoot, manifest } = await harness((_, index) => {
      if (index === 0) return bashCall('first', 'echo private > artifact')
      if (index === 1) return bashCall('second', 'cat artifact')
      if (index === 3) return bashCall('third', 'test ! -f artifact && touch new')
      return textReply(`answer-${index}`)
    })
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await cli(['--max-cycles', '2', 'do', 'work'])).toBe(0)
    expect(stdout.mock.calls.map(([text]) => text).join('')).toBe('answer-4\n')
    expect(agents).toHaveLength(2)
    expect(manifest()).toMatchObject({ maxCycles: 2, stopReason: 'max_cycles' })
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('do work')
    expect(JSON.stringify(adapter.requests[2]!.messages)).toContain('private')
    expect(JSON.stringify(adapter.requests[3]!.messages)).not.toContain('private')
    expect(readFileSync(join(sessionRoot, agents[0]!.id, 'work/artifact'), 'utf8')).toBe('private\n')
    expect(existsSync(join(sessionRoot, agents[1]!.id, 'work/new'))).toBe(true)
  })

  it('reads stdin and applies the configured limit without a CLI override', async () => {
    const { cli, adapter, agents } = await harness(() => textReply('done'))
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from(['piped task']) as typeof process.stdin)
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await cli([])).toBe(0)
    expect(agents).toHaveLength(4)
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('piped task')
  })

  it.each(['0', '-2', '1.5', '2x'])('rejects --max-cycles %s before starting a session', async value => {
    const { cli, agents } = await harness(() => textReply('unreachable'))
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await cli(['--max-cycles', value, 'task'])).toBe(1)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('positive integer'))
    expect(agents).toHaveLength(0)
  })

  it('waits for the answer after finish_run and stops early', async () => {
    const { ctx, agents, adapter, manifest } = await harness((_, index) =>
      index === 0 ? toolCall('done', 'finish_run', {}) : textReply('final answer'))
    expect(await runCycles(ctx, 'task')).toBe('final answer')
    expect(agents).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain('Provide your final response')
    expect(manifest()).toMatchObject({ status: 'completed', stopReason: 'finish_run' })
  })

  it('fails even after finish_run when the final request fails', async () => {
    const { ctx, agents, manifest } = await harness((_, index) =>
      index === 0 ? toolCall('done', 'finish_run', {}) : errorReply('provider failed'))
    await expect(runCycles(ctx, 'task')).rejects.toThrow('provider failed')
    expect(agents).toHaveLength(1)
    expect(ctx.agents.get(agents[0]!.id)).toBeUndefined()
    expect(manifest()).toMatchObject({ status: 'failed', stopReason: 'failed', cycles: [{ status: 'failed' }] })
  })

  it('stops on a blocked turn', async () => {
    const { ctx, adapter, manifest } = await harness(() => textReply('unreachable'))
    ctx.on('agent/pre-step', async () => ({ kind: 'reject' }))
    await expect(runCycles(ctx, 'task')).rejects.toThrow('blocked')
    expect(adapter.requests).toHaveLength(0)
    expect(manifest().cycles).toMatchObject([{ status: 'failed' }])
  })

  it('cancels the active turn and disposes its agent', async () => {
    const controller = new AbortController()
    const { ctx, agents, manifest } = await harness(() => {
      controller.abort()
      return textReply('too late')
    })
    await expect(runCycles(ctx, 'task', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(manifest()).toMatchObject({ status: 'cancelled', cycles: [{ status: 'cancelled' }] })
    expect(ctx.agents.get(agents[0]!.id)).toBeUndefined()
  })

  it('fails on a session flush error and releases the agent', async () => {
    const { ctx, agents, manifest } = await harness(() => textReply('done'))
    ctx.on('session/flush', () => { throw new Error('flush failed') })
    await expect(runCycles(ctx, 'task')).rejects.toThrow('flush failed')
    expect(manifest().cycles).toMatchObject([{ status: 'failed' }])
    expect(ctx.agents.get(agents[0]!.id)).toBeUndefined()
  })

  it('rejects invalid limits and manifest write failures before creating an agent', async () => {
    const { ctx, agents, root } = await harness(() => textReply('unreachable'))
    for (const maxCycles of [0, -1, 1.5, NaN, Infinity]) {
      await expect(runCycles(ctx, 'task', { maxCycles })).rejects.toThrow('positive integer')
    }
    writeFileSync(join(root, 'cycles'), 'not a directory')
    await expect(runCycles(ctx, 'task')).rejects.toThrow()
    expect(agents).toHaveLength(0)
  })

  it('omits empty reports', () => {
    const state = { runId: 'test', cycle: 2, maxCycles: 3, task: 'task', previousReply: ' ' }
    expect(buildCyclePrompt(state).user).toBe('Original task\ntask')
  })
})
