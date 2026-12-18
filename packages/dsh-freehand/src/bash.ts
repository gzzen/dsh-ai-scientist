/**
 * FreeHand single `bash` tool plugin for dsh.
 *
 * Faithful to microsoft/FreeHand (`runtime/agent.py`):
 * - Runs `bash -lc <command>` in a new process group (`detached: true`).
 * - Model chooses `timeout_s` per command (1..86400s, default 120s).
 * - Process group is killed (`SIGKILL` to `-pid`) on timeout or cancellation.
 * - Detached jobs (`nohup CMD > LOG 2>&1 &`) survive cleanly after return.
 * - Combined stdout+stderr is written to `<session_dir>/log/outputs/tNNN_cK.txt`.
 * - Output is middle-truncated to `toolOutputMaxChars` (default 40,000) with a
 *   pointer to the full output file, ending with `[exit N, X.Ys]` or
 *   `[killed after Ns timeout]`.
 */

import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterSchemaSpec, TerminalCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import {
  FreeHandConfigSchema,
  resolveFreeHandConfig,
  type FreeHandConfig,
  type FreeHandService,
} from './types.ts'

const MAX_DISK_READ_BYTES = 4_000_000
const HALF_DISK_READ_BYTES = 2_000_000

/**
 * Keep the beginning and end of long text, inserting a middle omission marker
 * pointing at `fullPath` when provided. Mirrors FreeHand's `truncate_middle`.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): string {
  if (text.length <= limit) return text
  const omitted = text.length - limit
  const headLen = Math.floor(limit / 2)
  const tailLen = limit - headLen
  const where = fullPath ? `; full output: ${fullPath}` : ''
  return `${text.slice(0, headLen)}\n…[${omitted} chars omitted${where}]…\n${text.slice(text.length - tailLen)}`
}

/** Read a command output file bounded to 4 MB (2 MB head + 2 MB tail when larger). */
function readBoundedFile(filePath: string): string {
  const size = statSync(filePath).size
  const fd = openSync(filePath, 'r')
  try {
    if (size <= MAX_DISK_READ_BYTES) {
      const buf = Buffer.alloc(size)
      let offset = 0
      while (offset < size) {
        const n = readSync(fd, buf, offset, size - offset, offset)
        if (n <= 0) break
        offset += n
      }
      return buf.subarray(0, offset).toString('utf8')
    }
    const head = Buffer.alloc(HALF_DISK_READ_BYTES)
    const tail = Buffer.alloc(HALF_DISK_READ_BYTES)
    readSync(fd, head, 0, HALF_DISK_READ_BYTES, 0)
    readSync(fd, tail, 0, HALF_DISK_READ_BYTES, size - HALF_DISK_READ_BYTES)
    const omittedBytes = size - MAX_DISK_READ_BYTES
    return (
      head.toString('utf8')
      + `\n…[${omittedBytes} bytes omitted here; full output: ${filePath}]…\n`
      + tail.toString('utf8')
    )
  } finally {
    closeSync(fd)
  }
}

/** Kill a detached child's entire process group cleanly. */
function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
  }
}

export interface BashExecutionOptions {
  command: string
  timeoutS?: number
  defaultTimeoutS?: number
  cwd: string
  outFile: string
  sessionDir?: string
  maxOutputChars?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

export interface BashExecutionResult {
  output: string
  exitCode: number | null
  killed: boolean
  durationS: number
  chars: number
  outFile: string
}

/** Execute one FreeHand `bash -lc` command with process-group timeout and spill file. */
export async function executeBashCommand(options: BashExecutionOptions): Promise<BashExecutionResult> {
  const rawTimeout = options.timeoutS ?? options.defaultTimeoutS ?? 120
  const timeoutS = Math.trunc(Number(rawTimeout))
  if (!Number.isFinite(rawTimeout) || Number.isNaN(timeoutS)) {
    return {
      output: `bash: timeout_s must be a number of seconds, got ${JSON.stringify(rawTimeout).slice(0, 200)}; the command was not run`,
      exitCode: null,
      killed: false,
      durationS: 0,
      chars: 0,
      outFile: options.outFile,
    }
  }
  if (timeoutS < 1 || timeoutS > 86400) {
    return {
      output: `bash: timeout_s must be between 1 and 86400 seconds, got ${timeoutS}; the command was not run`,
      exitCode: null,
      killed: false,
      durationS: 0,
      chars: 0,
      outFile: options.outFile,
    }
  }

  mkdirSync(options.cwd, { recursive: true })
  mkdirSync(dirname(options.outFile), { recursive: true })

  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) }
  if (options.sessionDir) {
    env.FREEHAND_SESSION = options.sessionDir
  }

  const prefix = `$ ${options.command}\n`
  const fd = openSync(options.outFile, 'w')
  writeSync(fd, prefix, null, 'utf8')

  const t0 = Date.now()
  let killed = false
  let aborted = false
  let exitCode: number | null = null

  try {
    exitCode = await new Promise<number | null>((resolvePromise, rejectPromise) => {
      const child = spawn('bash', ['-lc', options.command], {
        cwd: options.cwd,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      })

      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }

      const timer = setTimeout(() => {
        if (settled) return
        killed = true
        killProcessGroup(child.pid)
      }, timeoutS * 1000)
      timer.unref?.()

      const onAbort = () => {
        if (settled) return
        aborted = true
        killProcessGroup(child.pid)
      }

      if (options.signal?.aborted) {
        onAbort()
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true })
      }

      child.on('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(err)
      })

      child.on('close', (code, sig) => {
        if (settled) return
        settled = true
        cleanup()
        if (code !== null) {
          resolvePromise(code)
        } else {
          // Match Python subprocess negative-signal return codes on signal termination.
          resolvePromise(sig === 'SIGKILL' ? -9 : -15)
        }
      })
    })
  } finally {
    closeSync(fd)
  }

  if (aborted) {
    const err = new Error('bash command aborted')
    err.name = 'AbortError'
    throw err
  }

  const durationS = (Date.now() - t0) / 1000
  let text = readBoundedFile(options.outFile)
  if (text.startsWith(prefix)) {
    text = text.slice(prefix.length)
  }

  const maxChars = options.maxOutputChars ?? 40000
  const shown = truncateMiddle(text, maxChars, options.outFile)
  const tail = killed
    ? `[killed after ${timeoutS}s timeout]`
    : `[exit ${exitCode ?? 0}, ${durationS.toFixed(1)}s]`
  const output = (shown.trim() ? `${shown.replace(/\n+$/, '')}\n` : '') + tail

  return {
    output,
    exitCode,
    killed,
    durationS,
    chars: text.length,
    outFile: options.outFile,
  }
}

function currentUsername(): string {
  try {
    return userInfo().username || 'user'
  } catch {
    return process.env.USER || 'user'
  }
}

function bashToolDescription(user: string, workdirLabel: string, defaultTimeoutS: number): string {
  return (
    `Run a bash command (bash -lc) as ${user} in ${workdirLabel}. `
    + `Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds `
    + `(default ${defaultTimeoutS}). For a job that should keep running, start it detached and log to a file: `
    + `nohup CMD > LOG 2>&1 &  then read LOG later.`
  )
}

const DESCRIPTION_PARAM_DOC =
  'Required: a clear, concise description of what this command does, in active voice and in the person\'s language. '
  + 'Use plain words, not internal reasoning. Do not echo the command\'s text, flags or file paths.'

function parseTerminalExit(text: string): { body: string; exitCode?: number } {
  const match = text.match(/\n?\[exit (-?\d+), [0-9.]+s\]$/)
  if (!match) return { body: text }
  return {
    body: text.slice(0, match.index),
    exitCode: Number(match[1]),
  }
}

export const name = 'freehand-bash'
export const inject = ['tools']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  const resolved = resolveFreeHandConfig(config)
  const user = currentUsername()
  const workdirLabel = resolved.workdir ?? 'the working directory'
  const description = bashToolDescription(user, workdirLabel, resolved.bashTimeoutS)

  const parameters: ParameterSchemaSpec = resolved.requireDescription
    ? {
        command: { type: 'string', required: true },
        timeout_s: {
          type: 'integer',
          description: 'seconds before the command is killed',
        },
        description: {
          type: 'string',
          required: true,
          description: DESCRIPTION_PARAM_DOC,
        },
      }
    : {
        command: { type: 'string', required: true },
        timeout_s: {
          type: 'integer',
          description: 'seconds before the command is killed',
        },
      }

  const bashTool = defineTool({
    name: 'bash',
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    presentCall: (args): TerminalCallView => ({
      card: 'terminal',
      title: String(args.command),
      ...('description' in args && typeof args.description === 'string'
        ? { description: args.description }
        : {}),
    }),
    presentResult: (_args, result: ToolResult): ToolResultView | undefined => {
      const first = result.content.length === 1 ? result.content[0] : undefined
      if (!first || first.type !== 'text') return undefined
      const parsed = parseTerminalExit(first.text)
      return {
        card: 'terminal',
        output: parsed.body,
        ...(parsed.exitCode !== undefined ? { exitCode: parsed.exitCode } : {}),
      }
    },
    async execute(args, exec) {
      const freehand = ctx.get('freehand' as never) as FreeHandService | undefined
      const sessionId = exec.agent?.session.id
      const sessionState = freehand && sessionId ? freehand.ensureSession(sessionId) : undefined

      const workingDir = ctx.get('workingDirectory' as never) as WorkingDirectoryService | undefined
      const cwd = resolved.workdir
        ?? (exec.agent && workingDir ? workingDir.get(exec.agent.session) : undefined)
        ?? exec.agent?.session.header.cwd
        ?? process.cwd()

      const outFile = freehand && sessionId
        ? freehand.nextOutputPath(sessionId)
        : join(resolved.sessionRoot, 'outputs', `cmd_${Date.now()}.txt`)

      const result = await executeBashCommand({
        command: String(args.command),
        ...(typeof args.timeout_s === 'number' ? { timeoutS: args.timeout_s } : {}),
        defaultTimeoutS: resolved.bashTimeoutS,
        cwd,
        outFile,
        ...(sessionState ? { sessionDir: sessionState.dir } : {}),
        maxOutputChars: resolved.toolOutputMaxChars,
        signal: exec.signal,
      })

      if (sessionState && freehand) {
        sessionState.meta.bashCalls += 1
        sessionState.meta.toolCalls += 1
        freehand.journal(sessionState, 'tool_result', {
          tool: 'bash',
          exit_code: result.exitCode,
          killed: result.killed,
          duration_s: Number(result.durationS.toFixed(1)),
          chars: result.chars,
          output: result.outFile,
        })
      }

      return result.output
    },
  })

  ctx.tools.register(bashTool)
}
