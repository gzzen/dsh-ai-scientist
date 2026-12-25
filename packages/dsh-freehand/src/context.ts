import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isAgentLoopRequest,
  type GenerateOptions,
  type LlmFailure,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  dshMessageToTranscriptItem,
  estimateItemTokens,
  parseTranscriptBytes,
  sha256,
  transcriptItemsToDshMessages,
  writeJsonAtomic,
} from './transcript.ts'
import {
  FreeHandConfigSchema,
  createMeterCounters,
  resolveFreeHandConfig,
  resolveSessionDir,
  type FreeHandConfig,
  type FreeHandSessionMeta,
  type FreeHandSessionState,
  type FreeHandTranscriptItem,
  type ResolvedFreeHandConfig,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    freehand: FreeHandContextService
  }
}

// Keyed by root Context because envCtx.shellEnv is a per-scope traced proxy.
const shellEnvRegistry = new WeakMap<Context, {
  owners: Map<Context, FreeHandContextService>
  active?: { ctx: Context; dispose: () => void }
}>()

function attachShellEnv(envCtx: Context, service: FreeHandContextService): void {
  const root = envCtx[Context.root]
  let entry = shellEnvRegistry.get(root)
  if (!entry) {
    entry = { owners: new Map() }
    shellEnvRegistry.set(root, entry)
  }
  entry.owners.set(envCtx, service)

  const claim = () => {
    if (entry.active) return
    const next = entry.owners.keys().next()
    if (next.done) return
    const ownerCtx = next.value
    if (ownerCtx.shellEnv.list().some(v => v.key === 'DSH_TRANSCRIPT_PATH')) return
    const dispose = ownerCtx.shellEnv.register({
      name: 'freehand-context',
      variables: {
        DSH_FREEHAND_SESSION: { description: 'Current session directory holding transcript.json' },
        DSH_TRANSCRIPT_PATH: { description: 'Path to the editable transcript.json for this session' },
      },
      resolve: (execution) => {
        const sid = execution.agent?.session.id
        if (!sid) return {}
        for (const svc of entry.owners.values()) {
          const state = svc.getSession(sid)
          if (state) {
            return { DSH_FREEHAND_SESSION: state.dir, DSH_TRANSCRIPT_PATH: state.transcriptPath }
          }
        }
        return {}
      },
    })
    entry.active = { ctx: ownerCtx, dispose }
  }

  envCtx.effect(() => () => {
    entry.owners.delete(envCtx)
    if (entry.active?.ctx === envCtx) {
      entry.active.dispose()
      entry.active = undefined
      claim()
    }
  })
  claim()
}

function readTranscriptFile(path: string): { items: FreeHandTranscriptItem[]; raw: Buffer } | undefined {
  if (!existsSync(path)) return undefined
  try {
    const raw = readFileSync(path)
    return { items: parseTranscriptBytes(raw), raw }
  } catch {
    return undefined
  }
}

export function isTranscriptRejectionFailure(failure: LlmFailure): boolean {
  if (failure.status === 400 || failure.status === 422) return true
  const code = failure.code.toUpperCase()
  if (code.includes('INVALID_REQUEST') || code === 'BAD_REQUEST' || code === 'INVALID_ARGUMENT') return true
  const msg = failure.message.toLowerCase()
  return msg.includes('invalid') && /message|tool|role|input/.test(msg)
}

export function emergencyTrimItems(items: readonly FreeHandTranscriptItem[]): FreeHandTranscriptItem[] | null {
  if (items.length <= 4) return null
  // Start at a non-tool boundary so tool calls stay paired.
  let cut = Math.floor(items.length / 2)
  while (cut < items.length - 1 && items[cut]?.role === 'tool') cut += 1
  if (cut >= items.length - 1) return null
  return [
    items[0]!,
    {
      role: 'user',
      content: `[harness] context window exceeded; emergency fallback removed ${cut - 1} older item(s). You can edit transcript.json directly to manage your context.`,
    },
    ...items.slice(cut),
  ]
}

export class FreeHandContextService extends Service {
  static inject = ['agents', 'llm', 'sessions']
  static Config = FreeHandConfigSchema

  readonly config: ResolvedFreeHandConfig
  private readonly states = new Map<SessionId, FreeHandSessionState>()

  constructor(ctx: Context, config: FreeHandConfig = {}) {
    super(ctx, 'freehand')
    this.config = resolveFreeHandConfig(config)
    this.registerHooks()
  }

  transcriptPathFor(sessionId?: SessionId): string {
    if (!sessionId) return join(this.config.sessionRoot, 'transcript.json')
    return join(resolveSessionDir(this.config.sessionRoot, String(sessionId)), 'transcript.json')
  }

  getSession(sessionId: SessionId): FreeHandSessionState | undefined {
    return this.states.get(sessionId)
  }

  ensureSession(sessionId: SessionId): FreeHandSessionState {
    const existing = this.states.get(sessionId)
    if (existing) return existing

    const dir = resolveSessionDir(this.config.sessionRoot, String(sessionId))
    const stateDir = join(dir, '.state')
    const logDir = join(dir, 'log')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(logDir, { recursive: true })

    const transcriptPath = join(dir, 'transcript.json')
    const lastGoodPath = join(stateDir, 'transcript.last_good.json')
    const metaPath = join(stateDir, 'meta.json')
    const journalPath = join(logDir, 'journal.jsonl')

    let meta: FreeHandSessionMeta = {
      ...createMeterCounters(this.config.contextWindow),
      sessionId: String(sessionId),
      elapsedS: 0,
      transcriptSha: '',
      transcriptEdits: 0,
      transcriptEditPending: false,
    }
    if (existsSync(metaPath)) {
      try {
        meta = { ...meta, ...(JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<FreeHandSessionMeta>) }
      } catch {
        // Ignore corrupt meta.json and reinitialize cleanly.
      }
    }

    const loaded = readTranscriptFile(transcriptPath)
    const fallback = loaded ? undefined : readTranscriptFile(lastGoodPath)
    const initial = loaded ?? fallback
    const items = initial?.items ?? []
    if (loaded) meta.transcriptSha = sha256(loaded.raw)
    else if (fallback) meta.transcriptSha = ''

    const state: FreeHandSessionState = {
      sessionId,
      dir,
      transcriptPath,
      lastGoodPath,
      metaPath,
      journalPath,
      items,
      savedLen: items.length,
      savedBytes: initial?.raw.length ?? 0,
      overrideActive: items.length > 0,
      notes: [],
      meta,
      knownImages: new Map(),
      lastProcessedSeq: -1,
      lastStepEndSeq: -1,
    }

    this.states.set(sessionId, state)
    return state
  }

  /** Append a harness note; safe whether called before or after freehand-context's step/end handler. */
  addNote(sessionId: SessionId, text: string, options: { stepEndSeq?: number } = {}): void {
    const state = this.ensureSession(sessionId)
    state.overrideActive = true

    if (options.stepEndSeq !== undefined && state.lastStepEndSeq === options.stepEndSeq) {
      const idx = state.lastStepEndNoteIndex
      const existing = idx !== undefined ? state.items[idx] : undefined
      if (existing && existing.role === 'user' && typeof existing.content === 'string') {
        existing.content = `${existing.content}\n${text}`
      } else {
        state.items.push({ role: 'user', content: text })
        state.lastStepEndNoteIndex = state.items.length - 1
      }
      this.saveTranscript(state)
      this.saveMeta(state)
      return
    }

    state.notes.push(text)
  }

  private journal(state: FreeHandSessionState, kind: string, fields: Record<string, unknown> = {}): void {
    mkdirSync(dirname(state.journalPath), { recursive: true })
    appendFileSync(
      state.journalPath,
      JSON.stringify({ ts: new Date().toISOString(), turn: state.meta.turn, kind, ...fields }) + '\n',
      'utf8',
    )
  }

  private saveTranscript(state: FreeHandSessionState, snapshotLastGood = true): void {
    const { raw, sha } = writeJsonAtomic(state.transcriptPath, { items: state.items })
    state.savedBytes = raw.length
    state.savedLen = state.items.length
    state.meta.transcriptSha = sha
    if (snapshotLastGood && !state.meta.transcriptEditPending) {
      copyFileSync(state.transcriptPath, state.lastGoodPath)
    }
  }

  private saveMeta(state: FreeHandSessionState): void {
    state.meta.elapsedS = Number(((Date.now() - state.meta.t0) / 1000).toFixed(1))
    writeJsonAtomic(state.metaPath, state.meta)
  }

  private flushNotes(state: FreeHandSessionState): number | undefined {
    if (state.notes.length === 0) return undefined
    state.items.push({ role: 'user', content: state.notes.join('\n') })
    state.notes = []
    state.overrideActive = true
    return state.items.length - 1
  }

  private loadTranscriptIfEdited(state: FreeHandSessionState, when: 'mid-turn' | 'before-call'): boolean {
    if (!existsSync(state.transcriptPath)) return false
    let raw: Buffer
    try {
      raw = readFileSync(state.transcriptPath)
    } catch {
      return false
    }
    const currentSha = sha256(raw)
    if (currentSha === state.meta.transcriptSha) return false

    const tail = state.items.slice(state.savedLen)
    let editedItems: FreeHandTranscriptItem[]
    try {
      editedItems = parseTranscriptBytes(raw)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      state.notes.push(
        `[harness] transcript.json was edited but could not be loaded (${reason}); the previous transcript is used.`,
      )
      state.meta.transcriptSha = currentSha
      state.overrideActive = true
      return false
    }

    const beforeLen = state.savedLen
    const oldItems = state.items.slice(0, beforeLen)

    state.items = [...editedItems, ...tail]
    state.meta.transcriptSha = currentSha
    state.meta.transcriptEditPending = true
    state.meta.transcriptEdits += 1
    state.overrideActive = true

    const kept = tail.length > 0
      ? `; the ${tail.length} item(s) of the current turn were appended after them`
      : ''
    state.notes.push(
      `[harness] loaded your edited transcript.json (${beforeLen} -> ${editedItems.length} items${kept}).`,
    )

    this.journal(state, 'transcript_edit', {
      when,
      items_before: beforeLen,
      items_after: editedItems.length,
      tail: tail.length,
      bytes_before: state.savedBytes,
      bytes_after: raw.length,
      tokens_before_est: estimateItemTokens(oldItems),
      tokens_after_est: estimateItemTokens(editedItems),
    })
    return true
  }

  private revertToLastGood(
    state: FreeHandSessionState,
    reason: string,
    note = `[harness] your edited transcript.json was rejected by the API (${reason}); reverted to the last good transcript.`,
  ): boolean {
    const loaded = readTranscriptFile(state.lastGoodPath)
    if (!loaded) return false
    state.items = loaded.items
    state.meta.transcriptEditPending = false
    state.overrideActive = true
    state.notes.push(note)
    this.flushNotes(state)
    this.saveTranscript(state, false)
    this.saveMeta(state)
    this.journal(state, 'transcript_revert', { reason, restored_items: loaded.items.length })
    return true
  }

  private async *streamEdited(
    options: GenerateOptions,
    agent: Agent,
    state: FreeHandSessionState,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    this.flushNotes(state)
    const attachments = this.ctx.get('attachments')
    const cwd = this.config.workdir
      ?? this.ctx.get('workingDirectory')?.get(agent.session)
      ?? agent.session.header.cwd
      ?? process.cwd()
    const convert = () => transcriptItemsToDshMessages(state.items, {
      cwd,
      attachments,
      knownImages: state.knownImages,
      provider: options.provider,
      model: options.model,
    })

    let bodyMessages: Message[]
    try {
      bodyMessages = await convert()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const note = `[harness] failed to prepare edited transcript (${reason}); reverted to the last good transcript.`
      if (!this.revertToLastGood(state, reason, note)) {
        yield* next()
        return
      }
      bodyMessages = await convert()
    }

    const systemMessages = options.messages.filter(m => m.role === 'system')
    // Re-dispatched options omit the agent-loop marker, so our llm/stream listener passes them straight through.
    yield* this.ctx.llm.stream({ ...options, messages: [...systemMessages, ...bodyMessages] })
  }

  private registerHooks(): void {
    this.ctx.inject(['systemPrompt'], (spCtx) => {
      spCtx.systemPrompt.variable('transcript_path', assembleCtx =>
        this.transcriptPathFor(assembleCtx.session?.id),
      )
    })

    this.ctx.inject(['shellEnv'], (envCtx) => {
      attachShellEnv(envCtx, this)
    })

    this.ctx.on('agent/created', ({ agent }) => {
      const state = this.ensureSession(agent.session.id)
      const sel = agent.model.current()
      if (sel) {
        state.meta.provider = sel.provider
        state.meta.model = sel.model
      }
      this.saveMeta(state)
      return undefined
    })

    this.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const state = this.states.get(session.id)
      if (!state || event.seq <= state.lastProcessedSeq) return
      state.lastProcessedSeq = event.seq

      switch (event.type) {
        case 'request/context':
          state.meta.provider = event.data.provider
          state.meta.model = event.data.model
          if (event.data.contextWindow !== undefined && this.config.contextWindow === undefined) {
            state.meta.contextWindow = event.data.contextWindow
          }
          return

        case 'user/message': {
          const item = dshMessageToTranscriptItem(event.data, state.knownImages)
          if (item) {
            state.items.push(item)
            // Write immediately so step-1 bash calls already see the user task in transcript.json.
            this.saveTranscript(state)
            this.saveMeta(state)
          }
          return
        }

        case 'assistant/message': {
          const msg = event.data.message
          state.meta.turn += 1
          state.meta.provider = msg.source.provider
          state.meta.model = msg.source.model
          state.meta.transcriptEditPending = false
          const item = dshMessageToTranscriptItem(msg, state.knownImages)
          if (item) state.items.push(item)
          const text = msg.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
          if (text) this.journal(state, 'assistant', { text: text.slice(0, 4000) })
          return
        }

        case 'tool/result': {
          const item = dshMessageToTranscriptItem(event.data.message, state.knownImages)
          if (item) state.items.push(item)
          return
        }

        case 'step/end':
          this.loadTranscriptIfEdited(state, 'mid-turn')
          state.lastStepEndSeq = event.seq
          state.lastStepEndNoteIndex = this.flushNotes(state)
          this.saveTranscript(state)
          this.saveMeta(state)
          return
      }
    })

    this.ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
      const state = this.ensureSession(agent.session.id)
      state.meta.provider = modelSelection.provider
      state.meta.model = modelSelection.model
      this.loadTranscriptIfEdited(state, 'before-call')
      this.flushNotes(state)
      return next()
    })

    this.ctx.on('llm/stream', (options, next) => {
      // Only intercept loop-owned conversation calls; bypasses re-dispatched requests and auxiliary calls (e.g. titles).
      if (!isAgentLoopRequest(options)) return next()
      const agent = this.ctx.agents.currentInitiator()
      if (!agent) return next()
      const state = this.states.get(agent.session.id)
      if (!state || (!state.overrideActive && state.notes.length === 0)) return next()
      return this.streamEdited(options, agent, state, next)
    })

    this.ctx.on('agent/request-error', async ({ agent, failure }, next) => {
      const state = this.states.get(agent.session.id)
      if (!state) return next()

      if (state.meta.transcriptEditPending && isTranscriptRejectionFailure(failure)) {
        if (this.revertToLastGood(state, failure.message)) return { kind: 'retry' }
      }

      if (this.config.overflowFallback && failure.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
        const trimmed = emergencyTrimItems(state.items)
        if (trimmed) {
          state.items = trimmed
          state.meta.transcriptEditPending = false
          state.overrideActive = true
          this.saveTranscript(state)
          this.saveMeta(state)
          this.journal(state, 'overflow_fallback', { items_after: trimmed.length })
          return { kind: 'retry' }
        }
      }

      return next()
    })

    this.ctx.on('agent/disposed', ({ agent }) => {
      const state = this.states.get(agent.session.id)
      if (state) this.saveMeta(state)
      this.states.delete(agent.session.id)
    })
  }
}

export const name = 'freehand-context'
export const inject = FreeHandContextService.inject
export const Config = FreeHandContextService.Config
export default FreeHandContextService
