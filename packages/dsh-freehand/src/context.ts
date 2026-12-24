/**
 * FreeHand editable context manager (`transcript.json` sync, SHA-256 edit adoption,
 * `llm/stream` projection, API-rejection rollback, and optional overflow fallback).
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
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
  resolveFreeHandConfig,
  resolveSessionDir,
  type FreeHandConfig,
  type FreeHandService,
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

/**
 * Determine whether an LLM API error indicates a rejected transcript edit
 * (HTTP 400 / invalid request / malformed message or tool pairing).
 */
export function isTranscriptRejectionFailure(failure: LlmFailure): boolean {
  if (failure.status === 400 || failure.status === 422) return true
  const code = failure.code.toUpperCase()
  if (code.includes('INVALID_REQUEST') || code === 'BAD_REQUEST' || code === 'INVALID_ARGUMENT') return true
  const msg = failure.message.toLowerCase()
  return msg.includes('invalid') && (msg.includes('message') || msg.includes('tool') || msg.includes('role') || msg.includes('input'))
}

/**
 * Last-resort emergency trim when `overflowFallback` is enabled and the API returns
 * `CONTEXT_WINDOW_EXCEEDED`. Keeps the first item (original task) and the most recent
 * balanced tail of items.
 */
export function emergencyTrimItems(items: readonly FreeHandTranscriptItem[]): FreeHandTranscriptItem[] | null {
  if (items.length <= 4) return null
  const first = items[0]!
  // Keep roughly the newest half, starting at a non-tool boundary so tool calls stay paired.
  let cut = Math.max(1, Math.floor(items.length / 2))
  while (cut < items.length - 1 && items[cut]?.role === 'tool') {
    cut += 1
  }
  if (cut >= items.length - 1) return null
  const kept = items.slice(cut)
  const dropped = cut - 1
  const notice: FreeHandTranscriptItem = {
    role: 'user',
    content: `[harness] context window exceeded; emergency fallback removed ${dropped} older item(s). You can edit transcript.json directly to manage your context.`,
  }
  return [first, notice, ...kept]
}

/**
 * Cordis service (`ctx.freehand`) managing per-session FreeHand directories,
 * editable `transcript.json` adoption, turn metering, and `llm/stream` projection.
 */
export class FreeHandContextService extends Service implements FreeHandService {
  static inject = ['agents', 'llm', 'sessions']
  static Config = FreeHandConfigSchema

  readonly config: ResolvedFreeHandConfig
  private readonly states = new Map<SessionId, FreeHandSessionState>()
  private readonly knownImages = new Map<SessionId, Map<string, ImageAttachmentRef>>()
  private readonly bypassRequests = new WeakSet<GenerateOptions>()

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
      sessionId: String(sessionId),
      turn: 0,
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      lastContextTokens: 0,
      ...(this.config.contextWindow !== undefined ? { contextWindow: this.config.contextWindow } : {}),
      costUsd: 0,
      costKnown: true,
      t0: Date.now(),
      elapsedS: 0,
      transcriptSha: '',
      transcriptEdits: 0,
      transcriptEditPending: false,
    }

    let items: FreeHandTranscriptItem[] = []
    let transcriptSha = ''
    let savedBytes = 0
    let editedPending = false
    let overrideActive = false

    // Resume from existing on-disk state if present
    if (existsSync(metaPath)) {
      try {
        const diskMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<FreeHandSessionMeta>
        meta = { ...meta, ...diskMeta }
        editedPending = Boolean(meta.transcriptEditPending)
      } catch {
        // Ignore corrupt meta.json and reinitialize cleanly
      }
    }
    if (existsSync(transcriptPath)) {
      try {
        const raw = readFileSync(transcriptPath)
        items = parseTranscriptBytes(raw)
        transcriptSha = sha256(raw)
        savedBytes = raw.length
        overrideActive = items.length > 0
      } catch {
        if (existsSync(lastGoodPath)) {
          try {
            const raw = readFileSync(lastGoodPath)
            items = parseTranscriptBytes(raw)
            transcriptSha = ''
            savedBytes = raw.length
            overrideActive = items.length > 0
          } catch {
            // Fall back to empty items
          }
        }
      }
    }

    const state: FreeHandSessionState = {
      sessionId,
      dir,
      stateDir,
      logDir,
      transcriptPath,
      lastGoodPath,
      metaPath,
      journalPath,
      items,
      savedLen: items.length,
      savedBytes,
      transcriptSha,
      editedPending,
      overrideActive,
      notes: [],
      meta,
      lastProcessedSeq: -1,
      lastStepEndSeq: -1,
    }

    this.states.set(sessionId, state)
    this.knownImages.set(sessionId, new Map())
    return state
  }

  journal(state: FreeHandSessionState, kind: string, fields: Record<string, unknown> = {}): void {
    mkdirSync(state.logDir, { recursive: true })
    const entry = {
      ts: new Date().toISOString(),
      turn: state.meta.turn,
      kind,
      ...fields,
    }
    appendFileSync(state.journalPath, JSON.stringify(entry) + '\n', 'utf8')
  }

  /** Persist `transcript.json` atomically; snapshot `.state/transcript.last_good.json` when `good` is true. */
  saveTranscript(state: FreeHandSessionState, options: { good?: boolean } = {}): void {
    const good = options.good ?? true
    state.meta.transcriptEditPending = state.editedPending
    const { raw, sha } = writeJsonAtomic(state.transcriptPath, { items: state.items })
    state.savedBytes = raw.length
    state.transcriptSha = sha
    state.savedLen = state.items.length
    state.meta.transcriptSha = sha
    if (good && !state.editedPending) {
      copyFileSync(state.transcriptPath, state.lastGoodPath)
    }
  }

  /** Persist `.state/meta.json` atomically. */
  saveMeta(state: FreeHandSessionState): void {
    state.meta.elapsedS = Number(((Date.now() - state.meta.t0) / 1000).toFixed(1))
    writeJsonAtomic(state.metaPath, state.meta)
  }

  /**
   * Append a harness note to a session's editable transcript.
   * Safe regardless of whether the caller runs before or after `freehand-context`'s
   * `step/end` listener.
   */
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
      this.saveTranscript(state, { good: !state.editedPending })
      this.saveMeta(state)
      return
    }

    state.notes.push(text)
  }

  /** Flush queued harness notes as a user note item in `state.items`. */
  flushNotes(state: FreeHandSessionState): number | undefined {
    if (state.notes.length === 0) return undefined
    const text = state.notes.join('\n')
    state.notes = []
    state.items.push({ role: 'user', content: text })
    state.overrideActive = true
    return state.items.length - 1
  }

  /**
   * Check whether `transcript.json` was modified on disk since the last save.
   * Mirrors FreeHand's `load_transcript_if_edited`: preserves items appended
   * mid-turn (`tail = state.items.slice(state.savedLen)`), records a harness note,
   * and marks `editedPending = true` until an LLM call accepts the edited context.
   */
  loadTranscriptIfEdited(state: FreeHandSessionState, when: 'mid-turn' | 'before-call' = 'before-call'): boolean {
    if (!existsSync(state.transcriptPath)) return false
    let raw: Buffer
    try {
      raw = readFileSync(state.transcriptPath)
    } catch {
      return false
    }
    const currentSha = sha256(raw)
    if (currentSha === state.transcriptSha) return false

    const tail = state.items.slice(state.savedLen)
    let editedItems: FreeHandTranscriptItem[]
    try {
      editedItems = parseTranscriptBytes(raw)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      state.notes.push(
        `[harness] transcript.json was edited but could not be loaded (${reason}); the previous transcript is used.`,
      )
      state.transcriptSha = currentSha
      state.overrideActive = true
      return false
    }

    const beforeLen = state.savedLen
    const oldItems = state.items.slice(0, beforeLen)
    const tokensBefore = estimateItemTokens(oldItems)
    const tokensAfter = estimateItemTokens(editedItems)

    state.items = [...editedItems, ...tail]
    state.transcriptSha = currentSha
    state.editedPending = true
    state.overrideActive = true
    state.meta.transcriptEdits += 1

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
      tokens_before_est: tokensBefore,
      tokens_after_est: tokensAfter,
    })
    return true
  }

  /** Restore `state.items` from `.state/transcript.last_good.json` after an API rejection. */
  private revertToLastGood(state: FreeHandSessionState, reason: string): boolean {
    if (!existsSync(state.lastGoodPath)) return false
    try {
      const raw = readFileSync(state.lastGoodPath)
      const goodItems = parseTranscriptBytes(raw)
      state.items = goodItems
      state.editedPending = false
      state.overrideActive = true
      state.notes.push(
        `[harness] your edited transcript.json was rejected by the API (${reason}); reverted to the last good transcript.`,
      )
      this.flushNotes(state)
      this.saveTranscript(state, { good: false })
      this.saveMeta(state)
      this.journal(state, 'transcript_revert', { reason, restored_items: goodItems.length })
      return true
    } catch {
      return false
    }
  }

  private registerHooks(): void {
    // 0. Expose {{transcript_path}} to built-in dsh-system-prompt / dsh-persona
    this.ctx.inject(['systemPrompt'], (spCtx) => {
      spCtx.systemPrompt.variable('transcript_path', assembleCtx =>
        this.transcriptPathFor(assembleCtx.session?.id),
      )
    })

    // Expose $DSH_FREEHAND_SESSION and $DSH_TRANSCRIPT_PATH to built-in dsh-tool-bash
    this.ctx.inject(['shellEnv'], (envCtx) => {
      if (envCtx.shellEnv.list().some(v => v.key === 'DSH_TRANSCRIPT_PATH')) return
      envCtx.shellEnv.register({
        name: 'freehand-context',
        variables: {
          DSH_FREEHAND_SESSION: { description: 'Current session directory holding transcript.json' },
          DSH_TRANSCRIPT_PATH: { description: 'Path to the editable transcript.json for this session' },
        },
        resolve: (execution) => {
          const sid = execution.agent?.session.id
          const state = sid ? this.states.get(sid) : undefined
          if (!state) return {}
          return {
            DSH_FREEHAND_SESSION: state.dir,
            DSH_TRANSCRIPT_PATH: state.transcriptPath,
          }
        },
      })
    })

    // 1. Initialize FreeHand session directory on agent creation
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

    // 2. Mirror committed dsh session events into FreeHand's in-memory transcript & meter
    this.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const state = this.states.get(session.id)
      if (!state) return
      if (event.seq <= state.lastProcessedSeq) return
      state.lastProcessedSeq = event.seq

      const imgMap = this.knownImages.get(session.id)

      if (event.type === 'request/context') {
        state.meta.provider = event.data.provider
        state.meta.model = event.data.model
        if (event.data.contextWindow !== undefined && this.config.contextWindow === undefined) {
          state.meta.contextWindow = event.data.contextWindow
        }
        return
      }

      if (event.type === 'user/message') {
        const item = dshMessageToTranscriptItem(event.data, imgMap)
        if (item) {
          state.items.push(item)
          // Write transcript.json so even step 1 bash calls see the task in transcript.json.
          this.saveTranscript(state, { good: !state.editedPending })
          this.saveMeta(state)
        }
        return
      }

      if (event.type === 'assistant/message') {
        state.meta.turn += 1
        const msg = event.data.message
        state.meta.provider = msg.source.provider
        state.meta.model = msg.source.model
        const item = dshMessageToTranscriptItem(msg, imgMap)
        if (item) {
          state.items.push(item)
        }
        const textOnly = msg.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('')
        if (textOnly) {
          this.journal(state, 'assistant', { text: textOnly.slice(0, 4000) })
        }
        // An assistant message was accepted by the API: clear pending edit flag and update last_good
        // when this step finishes (or immediately if no tool calls follow).
        state.editedPending = false
        return
      }

      if (event.type === 'tool/result') {
        const item = dshMessageToTranscriptItem(event.data.message, imgMap)
        if (item) {
          state.items.push(item)
        }
        return
      }

      if (event.type === 'step/end') {
        // Detect mid-turn edits made to transcript.json through bash during this step
        this.loadTranscriptIfEdited(state, 'mid-turn')
        state.lastStepEndSeq = event.seq
        state.lastStepEndNoteIndex = this.flushNotes(state)
        this.saveTranscript(state, { good: !state.editedPending })
        this.saveMeta(state)
      }
    })

    // 3. Before each step, adopt any out-of-band / between-turn edits to transcript.json
    this.ctx.on('agent/pre-step', async ({ agent, modelSelection }, next): Promise<PreStepDecision> => {
      const state = this.ensureSession(agent.session.id)
      state.meta.provider = modelSelection.provider
      state.meta.model = modelSelection.model
      this.loadTranscriptIfEdited(state, 'before-call')
      this.flushNotes(state)
      return next()
    })

    // 4. Project edited FreeHand transcript (+ images + status lines) into outgoing LLM requests
    this.ctx.on('llm/stream', (options: GenerateOptions, next): AsyncIterable<StreamChunk> => {
      if (this.bypassRequests.has(options)) {
        return next()
      }

      const agent: Agent | undefined = this.ctx.agents.currentInitiator()
      if (!agent) return next()

      const state = this.states.get(agent.session.id)
      if (!state || (!state.overrideActive && state.notes.length === 0)) {
        return next()
      }

      const self = this
      return (async function* (): AsyncIterable<StreamChunk> {
        self.flushNotes(state)
        const attachments = self.ctx.get('attachments' as never) as AttachmentStore | undefined
        const imgMap = self.knownImages.get(agent.session.id)

        // Preserve system messages from dsh's assembled request, replace conversation history
        // with FreeHand's authoritative editable transcript items.
        const systemMessages = options.messages.filter(m => m.role === 'system')
        const workingDir = self.ctx.get('workingDirectory' as never) as WorkingDirectoryService | undefined
        const effectiveCwd = self.config.workdir
          ?? (workingDir ? workingDir.get(agent.session) : undefined)
          ?? agent.session.header.cwd
          ?? process.cwd()
        let bodyMessages: Message[]
        try {
          bodyMessages = await transcriptItemsToDshMessages(state.items, {
            cwd: effectiveCwd,
            ...(attachments ? { attachments } : {}),
            ...(imgMap ? { knownImages: imgMap } : {}),
            provider: options.provider,
            model: options.model,
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          state.notes.push(`[harness] failed to prepare edited transcript (${reason}); using previous transcript.`)
          if (self.revertToLastGood(state, reason)) {
            bodyMessages = await transcriptItemsToDshMessages(state.items, {
              cwd: effectiveCwd,
              ...(attachments ? { attachments } : {}),
              ...(imgMap ? { knownImages: imgMap } : {}),
              provider: options.provider,
              model: options.model,
            })
          } else {
            yield* next()
            return
          }
        }

        const editedOptions: GenerateOptions = {
          ...options,
          messages: [...systemMessages, ...bodyMessages],
        }
        self.bypassRequests.add(editedOptions)
        yield* self.ctx.llm.stream(editedOptions)
      })()
    })

    // 5. Recover automatically if the API rejects an edited transcript, or on last-resort context overflow
    this.ctx.on('agent/request-error', async ({ agent, failure }, next): Promise<RequestErrorAction> => {
      const state = this.states.get(agent.session.id)
      if (!state) return next()

      if (state.editedPending && isTranscriptRejectionFailure(failure)) {
        const reverted = this.revertToLastGood(state, failure.message)
        if (reverted) {
          return { kind: 'retry' }
        }
      }

      if (this.config.overflowFallback && failure.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
        const trimmed = emergencyTrimItems(state.items)
        if (trimmed) {
          state.items = trimmed
          state.editedPending = false
          state.overrideActive = true
          this.saveTranscript(state, { good: true })
          this.saveMeta(state)
          this.journal(state, 'overflow_fallback', { items_after: trimmed.length })
          return { kind: 'retry' }
        }
      }

      return next()
    })

    // 6. Clean up live references on agent disposal (keeping durable files on disk)
    this.ctx.on('agent/disposed', ({ agent }) => {
      const state = this.states.get(agent.session.id)
      if (state) {
        this.saveMeta(state)
      }
    })
  }
}

export const name = 'freehand-context'
export const inject = FreeHandContextService.inject
export const Config = FreeHandContextService.Config
export default FreeHandContextService
