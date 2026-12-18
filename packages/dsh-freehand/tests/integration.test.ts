/**
 * End-to-end Cordis integration tests for `@dsh-ai-scientist/dsh-freehand`
 * mounted inside real `dsh-agent-loop`, `dsh-session-store`, `dsh-system-prompt`,
 * `dsh-tools`, `dsh-tool-registry-native`, and `dsh-llm`.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Timer from '@deepseek-ai/cordis-plugin-timer'
import * as AgentRegistry from '@deepseek-ai/dsh-agent'
import * as AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as LlmModule from '@deepseek-ai/dsh-llm'
import { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as SessionPersistenceJsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SessionProjection from '@deepseek-ai/dsh-session-projection'
import * as SessionStore from '@deepseek-ai/dsh-session-store'
import * as SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import * as Tools from '@deepseek-ai/dsh-tools'
import * as FsLocal from '@deepseek-ai/dsh-fs-local'
import * as WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as FreeHand from '../src/index.ts'
import * as FreeHandBash from '../src/bash.ts'
import FreeHandContextService from '../src/context.ts'
import * as FreeHandMeter from '../src/meter.ts'
import * as FreeHandPrompt from '../src/prompt.ts'
import * as FreeHandWorkdir from '../src/workdir.ts'

// Valid 1x1 PNG for image viewing test
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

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
  const argsJson = JSON.stringify({ command })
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

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function asPlugin(mod: Record<string, unknown>): any {
  return 'default' in mod && mod.default ? mod.default : mod
}

async function createTestHarness(responder: ScriptedResponder) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-freehand-e2e-'))
  const workdir = join(root, 'work')
  const sessionRoot = join(root, 'freehand-sessions')
  const jsonlRoot = join(root, 'dsh-sessions')

  const ctx = new Context()
  ctx.plugin(asPlugin(Timer))
  ctx.plugin(asPlugin(LlmModule))
  ctx.plugin(asPlugin(SessionStore))
  ctx.plugin(asPlugin(SessionProjection))
  ctx.plugin(asPlugin(SessionPersistenceJsonl), { root: jsonlRoot, compression: 'none' })
  ctx.plugin(asPlugin(SessionDataPersisted))
  ctx.plugin(asPlugin(SystemPrompt), { includeHarnessIdentity: false, includeRuntimeContext: false })
  ctx.plugin(asPlugin(Tools))
  ctx.plugin(asPlugin(ToolRegistryNative))
  ctx.plugin(asPlugin(AgentRegistry))
  ctx.plugin(asPlugin(AgentLoop))
  ctx.plugin(FreeHand, {
    sessionRoot,
    workdir,
    bashTimeoutS: 30,
    statusLine: true,
    contextWindow: 100_000,
  })

  await new Promise<void>((resolveReady) => {
    ctx.inject(['agentLoop', 'freehand' as never], () => {
      resolveReady()
    })
  })

  const adapter = new ScriptedAdapter(responder)
  ctx.llm.registerAdapter(['fake'], adapter)

  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  return { ctx, adapter, root, workdir, sessionRoot }
}

describe('dsh-freehand integration', () => {
  it('exposes only the ~200-word FreeHand prompt and single bash tool, and adopts mid-turn transcript.json edits', async () => {
    const sessionId = brandString<SessionId>('session-edit-test')
    let transcriptPath = ''

    const { ctx, adapter, sessionRoot } = await createTestHarness((options, callIndex) => {
      if (callIndex === 0) {
        // Call 0: run bash to edit transcript.json and replace the original noisy prompt with a concise summary
        return bashCall(
          'call_edit',
          `python3 -c '
import json, os
p = os.path.join(os.environ["FREEHAND_SESSION"], "transcript.json")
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

    transcriptPath = ctx.freehand.transcriptPathFor(sessionId)

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'ORIGINAL_LONG_TASK_MESSAGE' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    // 1. Verify exact 2 calls: call 0 (bash edit) and call 1 (final answer)
    expect(adapter.requests).toHaveLength(2)

    // 2. Verify only the single `bash` tool and FreeHand prompt were sent
    const req0 = adapter.requests[0]!
    expect(req0.tools?.map(t => t.name)).toEqual(['bash'])
    const sysText = req0.messages
      .filter(m => m.role === 'system')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(sysText).toContain('Tool: bash.')
    expect(sysText).toContain(transcriptPath)
    expect(sysText.split(/\s+/).length).toBeLessThan(260)

    // 3. Verify Call 1 received the model's edited transcript + harness load note + status line!
    const req1 = adapter.requests[1]!
    const req1Text = JSON.stringify(req1.messages)
    expect(req1Text).toContain('SHORTENED_TASK_BY_MODEL')
    expect(req1Text).not.toContain('ORIGINAL_LONG_TASK_MESSAGE')
    expect(req1Text).toContain('loaded your edited transcript.json')
    expect(req1Text).toContain('[harness] turn 1 | context 150 / 100,000 tokens')

    // 4. Verify on-disk FreeHand artifacts
    expect(existsSync(transcriptPath)).toBe(true)
    expect(existsSync(join(sessionRoot, 'session-edit-test', '.state', 'meta.json'))).toBe(true)
    expect(existsSync(join(sessionRoot, 'session-edit-test', '.state', 'transcript.last_good.json'))).toBe(true)
    expect(existsSync(join(sessionRoot, 'session-edit-test', 'log', 'journal.jsonl'))).toBe(true)
    expect(existsSync(join(sessionRoot, 'session-edit-test', 'log', 'outputs', 't001_c1.txt'))).toBe(true)

    const meta = JSON.parse(readFileSync(join(sessionRoot, 'session-edit-test', '.state', 'meta.json'), 'utf8'))
    expect(meta.turn).toBe(2)
    expect(meta.bashCalls).toBe(1)
    expect(meta.transcriptEdits).toBe(1)
  })

  it('reverts transcript.json to last_good and retries when the API rejects an edited transcript', async () => {
    const sessionId = brandString<SessionId>('session-rollback-test')

    const { ctx, adapter } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) {
        // Model writes an edit that causes API 400 on the next call
        return bashCall(
          'call_bad_edit',
          `python3 -c '
import json, os
p = os.path.join(os.environ["FREEHAND_SESSION"], "transcript.json")
json.dump({"items": [{"role": "tool", "call_id": "orphan_call", "content": "broken"}]}, open(p, "w"))
print("WROTE_BROKEN_EDIT")
'`,
        )
      }
      if (callIndex === 1) {
        // Simulate provider rejecting the broken edited transcript with HTTP 400
        return errorReply('invalid tool_result without matching tool_use', 400)
      }
      // Call 2 (automatic retry after rollback) succeeds!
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
    const retryReq = adapter.requests[2]!
    const retryJson = JSON.stringify(retryReq.messages)
    // Reverted back to GOOD_INITIAL_PROMPT and notified the model why!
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
p = os.path.join(os.environ["FREEHAND_SESSION"], "transcript.json")
d = json.load(open(p))
d["items"].append({"role": "user", "content": [{"type": "image", "path": "sample.png"}]})
json.dump(d, open(p, "w"))
print("ADDED_IMAGE")
'`,
        )
      }
      return textReply('SAW_IMAGE')
    })

    // Seed sample.png in workdir
    mkdirSync(workdir, { recursive: true })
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
    const req1 = adapter.requests[1]!
    const hasImageBlock = req1.messages.some(m =>
      m.content.some(b => b.type === 'image' && b.attachment.mediaType === 'image/png'),
    )
    expect(hasImageBlock).toBe(true)
  })

  it('runs freehand-meter standalone without freehand-context via agent/pre-step without forcing extra turns', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-freehand-meter-only-'))
    const workdir = join(root, 'work')
    const jsonlRoot = join(root, 'dsh-sessions')

    const ctx = new Context()
    ctx.plugin(asPlugin(Timer))
    ctx.plugin(asPlugin(LlmModule))
    ctx.plugin(asPlugin(SessionStore))
    ctx.plugin(asPlugin(SessionProjection))
    ctx.plugin(asPlugin(SessionPersistenceJsonl), { root: jsonlRoot, compression: 'none' })
    ctx.plugin(asPlugin(SessionDataPersisted))
    ctx.plugin(asPlugin(SystemPrompt), { includeHarnessIdentity: false, includeRuntimeContext: false })
    ctx.plugin(asPlugin(Tools))
    ctx.plugin(asPlugin(ToolRegistryNative))
    ctx.plugin(asPlugin(AgentRegistry))
    ctx.plugin(asPlugin(AgentLoop))
    // Mount ONLY freehand-meter + freehand-bash (NO freehand-context!)
    ctx.plugin(FreeHandMeter, { contextWindow: 100_000, statusLine: true })
    ctx.plugin(FreeHandBash, { workdir, bashTimeoutS: 30 })

    await new Promise<void>((resolveReady) => {
      ctx.inject(['agentLoop'], () => { resolveReady() })
    })

    const adapter = new ScriptedAdapter((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_m1', 'echo hi')
      if (callIndex === 1) return textReply('FIRST_DONE')
      return textReply('SECOND_DONE')
    })
    ctx.llm.registerAdapter(['fake'], adapter)

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    })

    const sessionId = brandString<SessionId>('session-meter-standalone')
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    // Turn 1: bash call + final reply (must stop at 2 requests, no extra loop!)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run echo hi' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain(
      '[harness] turn 1 | context 150 / 100,000 tokens',
    )

    // Turn 2: follow-up receives Turn 1's final step status line cleanly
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

  it('produces identical combined transcript notes when freehand-meter mounts before freehand-context', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-freehand-order-'))
    const workdir = join(root, 'work')
    const sessionRoot = join(root, 'freehand-sessions')
    const jsonlRoot = join(root, 'dsh-sessions')

    const ctx = new Context()
    ctx.plugin(asPlugin(Timer))
    ctx.plugin(asPlugin(LlmModule))
    ctx.plugin(asPlugin(SessionStore))
    ctx.plugin(asPlugin(SessionProjection))
    ctx.plugin(asPlugin(SessionPersistenceJsonl), { root: jsonlRoot, compression: 'none' })
    ctx.plugin(asPlugin(SessionDataPersisted))
    ctx.plugin(asPlugin(SystemPrompt), { includeHarnessIdentity: false, includeRuntimeContext: false })
    ctx.plugin(asPlugin(Tools))
    ctx.plugin(asPlugin(ToolRegistryNative))
    ctx.plugin(asPlugin(AgentRegistry))
    ctx.plugin(asPlugin(AgentLoop))
    // Deliberately mount freehand-meter BEFORE freehand-context
    const sharedConfig = { sessionRoot, workdir, bashTimeoutS: 30, statusLine: true, contextWindow: 100_000 }
    ctx.plugin(FreeHandMeter, sharedConfig)
    ctx.plugin(FreeHandContextService, sharedConfig)
    ctx.plugin(FreeHandPrompt, sharedConfig)
    ctx.plugin(FreeHandBash, sharedConfig)

    await new Promise<void>((resolveReady) => {
      ctx.inject(['agentLoop', 'freehand' as never], () => { resolveReady() })
    })

    const adapter = new ScriptedAdapter((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_ord', 'echo order-ok')
      return textReply('ORDER_DONE')
    })
    ctx.llm.registerAdapter(['fake'], adapter)

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    })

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

  it('creates a per-task work directory and switches workingDirectory + bash into it via freehand-workdir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-freehand-workdir-'))
    const sessionRoot = join(root, 'freehand-sessions')
    const jsonlRoot = join(root, 'dsh-sessions')

    const ctx = new Context()
    ctx.plugin(asPlugin(Timer))
    ctx.plugin(asPlugin(LlmModule))
    ctx.plugin(asPlugin(SessionStore))
    ctx.plugin(asPlugin(SessionProjection))
    ctx.plugin(asPlugin(SessionPersistenceJsonl), { root: jsonlRoot, compression: 'none' })
    ctx.plugin(asPlugin(SessionDataPersisted))
    ctx.plugin(asPlugin(FsLocal))
    ctx.plugin(asPlugin(WorkingDirectory))
    ctx.plugin(asPlugin(SystemPrompt), { includeHarnessIdentity: false, includeRuntimeContext: false })
    ctx.plugin(asPlugin(Tools))
    ctx.plugin(asPlugin(ToolRegistryNative))
    ctx.plugin(asPlugin(AgentRegistry))
    ctx.plugin(asPlugin(AgentLoop))
    ctx.plugin(FreeHandContextService, { sessionRoot })
    ctx.plugin(FreeHandWorkdir, { subdir: 'work' })
    ctx.plugin(FreeHandPrompt, { sessionRoot })
    ctx.plugin(FreeHandBash, { sessionRoot, bashTimeoutS: 30 })

    await new Promise<void>((resolveReady) => {
      ctx.inject(['agentLoop', 'workingDirectory', 'freehand' as never], () => { resolveReady() })
    })

    const adapter = new ScriptedAdapter((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_pwd', 'pwd && touch artifact.txt')
      return textReply('WORKDIR_DONE')
    })
    ctx.llm.registerAdapter(['fake'], adapter)

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    })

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
