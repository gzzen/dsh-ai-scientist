/**
 * End-to-end Cordis integration tests for `@dsh-ai-scientist/dsh-freehand`
 * layered over built-in `dsh` components (`dsh-system-prompt`, `dsh-tool-bash`,
 * `dsh-bash-local`, `dsh-shell-env`, `dsh-token-meter`, `dsh-working-directory`,
 * `dsh-agent-loop`).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Timer from '@deepseek-ai/cordis-plugin-timer'
import * as AgentRegistry from '@deepseek-ai/dsh-agent'
import * as AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as BashLocal from '@deepseek-ai/dsh-bash-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as FsLocal from '@deepseek-ai/dsh-fs-local'
import * as LlmModule from '@deepseek-ai/dsh-llm'
import { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as SessionPersistenceJsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SessionProjection from '@deepseek-ai/dsh-session-projection'
import * as SessionStore from '@deepseek-ai/dsh-session-store'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import * as SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import * as SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as ToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import * as Tools from '@deepseek-ai/dsh-tools'
import * as WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import FreeHandContextService from '../src/context.ts'
import * as FreeHandMeter from '../src/meter.ts'
import * as FreeHandWorkdir from '../src/workdir.ts'

// Valid 1x1 PNG for image viewing test
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const FREEHAND_PROMPT = `You are a coding agent. Tool: bash.
Your editable context is stored in {{transcript_path}}. To view an image, add {"type": "image", "path": "/abs/path/to/image.png"} to {{transcript_path}}.`

type ScriptedResponder = (options: GenerateOptions, callIndex: number) => AsyncIterable<StreamChunk>

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private callIndex = 0

  constructor(private readonly responder: ScriptedResponder) {
    super()
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    return this.responder(options, this.callIndex++)
  }
}

async function* textReply(text: string, usage = { inputTokens: 100, outputTokens: 20 }): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* bashCall(id: string, command: string, usage = { inputTokens: 150, outputTokens: 30 }): AsyncIterable<StreamChunk> {
  const callId = brandString<ToolCallId>(id)
  const argsJson = JSON.stringify({ description: 'Run test command', command })
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name: 'bash', argumentsDelta: argsJson }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: callId, name: 'bash', arguments: argsJson },
  }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

async function* errorReply(message: string, status = 400): AsyncIterable<StreamChunk> {
  const err = new LlmError(message, 'INVALID_REQUEST' as never, { status })
  yield { type: 'finish', reason: { kind: 'error', failure: err.failure } }
}

function asPlugin(mod: Record<string, unknown>): any {
  return 'default' in mod && mod.default ? mod.default : mod
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

interface HarnessOptions {
  withContext?: boolean
  withMeter?: boolean
  withWorkdir?: boolean
  meterBeforeContext?: boolean
  personaPrefix?: string
}

async function createTestHarness(responder: ScriptedResponder, opts: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-freehand-e2e-'))
  const workdir = join(root, 'work')
  mkdirSync(workdir, { recursive: true })
  const sessionRoot = join(root, 'freehand-sessions')
  const jsonlRoot = join(root, 'dsh-sessions')

  const withContext = opts.withContext ?? true
  const withMeter = opts.withMeter ?? true
  const withWorkdir = opts.withWorkdir ?? false

  const ctx = new Context()
  ctx.plugin(asPlugin(Timer))
  ctx.plugin(asPlugin(LlmModule))
  ctx.plugin(asPlugin(SessionStore))
  ctx.plugin(asPlugin(SessionProjection))
  ctx.plugin(asPlugin(SessionPersistenceJsonl), { root: jsonlRoot, compression: 'none' })
  ctx.plugin(asPlugin(SessionDataPersisted))
  ctx.plugin(asPlugin(TokenMeter))
  ctx.plugin(asPlugin(FsLocal))
  ctx.plugin(asPlugin(WorkingDirectory), { defaultDirectory: workdir })
  ctx.plugin(asPlugin(SubprocessLocal))
  ctx.plugin(asPlugin(BashLocal))
  ctx.plugin(asPlugin(ShellEnv))
  ctx.plugin(asPlugin(SystemPrompt), {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: opts.personaPrefix ?? (withContext ? FREEHAND_PROMPT : 'You are a coding agent.'),
  })
  ctx.plugin(asPlugin(Tools))
  ctx.plugin(asPlugin(ToolRegistryNative))
  ctx.plugin(asPlugin(ToolBash), { enableRunInBackground: false, promoteOnTimeout: false })
  ctx.plugin(asPlugin(AgentRegistry))
  ctx.plugin(asPlugin(AgentLoop))

  const fhConfig = { sessionRoot, workdir: withWorkdir ? undefined : workdir, statusLine: true, contextWindow: 100_000 }
  if (opts.meterBeforeContext && withMeter) ctx.plugin(FreeHandMeter, fhConfig)
  if (withContext) ctx.plugin(FreeHandContextService, fhConfig)
  if (!opts.meterBeforeContext && withMeter) ctx.plugin(FreeHandMeter, fhConfig)
  if (withWorkdir) ctx.plugin(FreeHandWorkdir, { subdir: 'work' })

  const waitDeps = ['agentLoop', 'workingDirectory', 'tokenMeter', ...(withContext ? ['freehand' as never] : [])]
  await new Promise<void>((resolveReady) => {
    ctx.inject(waitDeps as any, () => { resolveReady() })
  })

  const adapter = new ScriptedAdapter(responder)
  ctx.llm.registerAdapter(['fake'], adapter)

  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  return { ctx, adapter, root, workdir, sessionRoot }
}

describe('dsh-freehand integration (over built-in dsh prompt, bash, and tokenMeter)', () => {
  it('interpolates {{transcript_path}} in built-in dsh-system-prompt, exposes $DSH_TRANSCRIPT_PATH to built-in bash, and adopts mid-turn edits', async () => {
    const sessionId = brandString<SessionId>('session-edit-test')

    const { ctx, adapter, sessionRoot } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) {
        return bashCall(
          'call_edit',
          `python3 -c '
import json, os
p = os.environ["DSH_TRANSCRIPT_PATH"]
d = json.load(open(p))
d["items"] = [{"role": "user", "content": "SHORTENED_TASK_BY_MODEL"}]
json.dump(d, open(p, "w"))
print("EDITED_OK")
'`,
        )
      }
      return textReply('ALL_DONE')
    })

    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    const transcriptPath = ctx.freehand.transcriptPathFor(sessionId)

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'ORIGINAL_LONG_TASK_MESSAGE' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)

    // Built-in tool-bash is the sole tool, and built-in system-prompt resolved {{transcript_path}}
    const req0 = adapter.requests[0]!
    expect(req0.tools?.map(t => t.name)).toEqual(['bash'])
    const sysText = req0.messages
      .filter(m => m.role === 'system')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(sysText).toContain(transcriptPath)
    expect(sysText).toContain('{"type": "image", "path": "/abs/path/to/image.png"}')

    // Call 1 received the edited transcript + harness load note + status line
    const req1Text = JSON.stringify(adapter.requests[1]!.messages)
    expect(req1Text).toContain('SHORTENED_TASK_BY_MODEL')
    expect(req1Text).not.toContain('ORIGINAL_LONG_TASK_MESSAGE')
    expect(req1Text).toContain('loaded your edited transcript.json')
    expect(req1Text).toContain('[harness] turn 1 | context 150 / 100,000 tokens')

    const meta = JSON.parse(readFileSync(join(sessionRoot, 'session-edit-test', '.state', 'meta.json'), 'utf8'))
    expect(meta.turn).toBe(2)
    expect(meta.transcriptEdits).toBe(1)
  })

  it('reverts transcript.json to last_good and retries when the API rejects an edited transcript', async () => {
    const sessionId = brandString<SessionId>('session-rollback-test')

    const { ctx, adapter } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) {
        return bashCall(
          'call_bad_edit',
          `python3 -c '
import json, os
json.dump({"items": [{"role": "tool", "call_id": "orphan_call", "content": "broken"}]}, open(os.environ["DSH_TRANSCRIPT_PATH"], "w"))
'`,
        )
      }
      if (callIndex === 1) return errorReply('invalid tool_result without matching tool_use', 400)
      return textReply('RECOVERED_AFTER_ROLLBACK')
    })

    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'GOOD_INITIAL_PROMPT' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    const retryJson = JSON.stringify(adapter.requests[2]!.messages)
    expect(retryJson).toContain('GOOD_INITIAL_PROMPT')
    expect(retryJson).not.toContain('orphan_call')
    expect(retryJson).toContain('rejected by the API')
  })

  it('loads images added by the model to transcript.json into the next LLM request', async () => {
    const sessionId = brandString<SessionId>('session-image-test')

    const { ctx, adapter, workdir } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) {
        return bashCall(
          'call_add_img',
          `python3 -c '
import json, os
p = os.environ["DSH_TRANSCRIPT_PATH"]
d = json.load(open(p))
d["items"].append({"role": "user", "content": [{"type": "image", "path": "sample.png"}]})
json.dump(d, open(p, "w"))
'`,
        )
      }
      return textReply('SAW_IMAGE')
    })

    writeFileSync(join(workdir, 'sample.png'), TINY_PNG)

    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Inspect sample.png' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    const hasImageBlock = adapter.requests[1]!.messages.some(m =>
      m.content.some(b => b.type === 'image' && b.attachment.mediaType === 'image/png'),
    )
    expect(hasImageBlock).toBe(true)
  })

  it('runs freehand-meter standalone without freehand-context via agent/pre-step', async () => {
    const { ctx, adapter } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_m1', 'echo hi')
      if (callIndex === 1) return textReply('FIRST_DONE')
      return textReply('SECOND_DONE')
    }, { withContext: false, withMeter: true })

    const sessionId = brandString<SessionId>('session-meter-standalone')
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run echo hi' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain(
      '[harness] turn 1 | context 150 / 100,000 tokens',
    )

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Follow up' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    expect(JSON.stringify(adapter.requests[2]!.messages)).toContain(
      '[harness] turn 2 | context 100 / 100,000 tokens',
    )
  })

  it('handles reverse mount order (freehand-meter before freehand-context) cleanly', async () => {
    const { ctx, adapter, sessionRoot } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_ord', 'echo order-ok')
      return textReply('ORDER_DONE')
    }, { meterBeforeContext: true })

    const sessionId = brandString<SessionId>('session-order-test')
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Check order' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain(
      '[harness] turn 1 | context 150 / 100,000 tokens',
    )
    const meta = JSON.parse(readFileSync(join(sessionRoot, 'session-order-test', '.state', 'meta.json'), 'utf8'))
    expect(meta.inputTokens).toBe(250)
    expect(meta.outputTokens).toBe(50)
  })

  it('creates a per-task work directory and switches built-in dsh-tool-bash into it via freehand-workdir', async () => {
    const { ctx, sessionRoot } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_pwd', 'pwd && touch artifact.txt')
      return textReply('WORKDIR_DONE')
    }, { withWorkdir: true })

    const sessionId = brandString<SessionId>('session-task-dir')
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Create artifact' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    const expectedWorkDir = join(sessionRoot, 'session-task-dir', 'work')
    expect(ctx.workingDirectory.get(handle.agent.session)).toBe(expectedWorkDir)
    expect(existsSync(join(expectedWorkDir, 'artifact.txt'))).toBe(true)
  })
})
