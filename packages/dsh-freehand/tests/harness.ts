import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Timer from '@deepseek-ai/cordis-plugin-timer'
import * as AgentRegistry from '@deepseek-ai/dsh-agent'
import * as AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as BashLocal from '@deepseek-ai/dsh-bash-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as FsLocal from '@deepseek-ai/dsh-fs-local'
import * as LlmModule from '@deepseek-ai/dsh-llm'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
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

const FREEHAND_PROMPT = `You are a coding agent. Tool: bash.
Your editable context is stored in {{transcript_path}}. To view an image, add {"type": "image", "path": "/abs/path/to/image.png"} to {{transcript_path}}.`

export type ScriptedResponder = (options: GenerateOptions, callIndex: number) => AsyncIterable<StreamChunk>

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

export async function* textReply(text: string, usage = { inputTokens: 100, outputTokens: 20 }): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export function bashCall(id: string, command: string) {
  return toolCall(id, 'bash', { description: 'Run test command', command })
}

export async function* toolCall(id: string, name: string, args: object, usage = { inputTokens: 150, outputTokens: 30 }): AsyncIterable<StreamChunk> {
  const callId = brandString<ToolCallId>(id)
  const argsJson = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argsJson }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: callId, name, arguments: argsJson },
  }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

export async function* errorReply(message: string, status = 400): AsyncIterable<StreamChunk> {
  const err = new LlmError(message, 'INVALID_REQUEST' as never, { status })
  yield { type: 'finish', reason: { kind: 'error', failure: err.failure } }
}

function asPlugin(mod: Record<string, unknown>): any {
  return 'default' in mod && mod.default ? mod.default : mod
}

export const cleanups: Array<() => Promise<void> | void> = []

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

export async function createTestHarness(responder: ScriptedResponder, opts: HarnessOptions = {}) {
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
