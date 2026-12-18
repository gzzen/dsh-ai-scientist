/**
 * Per-task run directory plugin for dsh (`freehand-workdir`).
 *
 * - `perTask` (default true): on new session startup, creates `<sessionDir>/work`
 *   (or `$DSH_HOME/runs/<id>/work` standalone) and calls `ctx.workingDirectory.set()`.
 * - `registerWorkspace` (default false): on host boot, ensures the runs root is
 *   registered at the top of `ctx.workspaceRegistry` so `dsh web` defaults to it.
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { resolveSessionDir, type FreeHandService } from './types.ts'

export interface FreeHandWorkdirConfig {
  runsRoot?: string
  subdir?: string
  perTask?: boolean
  registerWorkspace?: boolean
  workspaceTitle?: string
}

export const name = 'freehand-workdir'
export const inject = ['agents', 'workingDirectory']
export const Config: z<FreeHandWorkdirConfig> = z.object({
  runsRoot: z.string(),
  subdir: z.string().default('work'),
  perTask: z.boolean().default(true),
  registerWorkspace: z.boolean().default(false),
  workspaceTitle: z.string().default('freehand-sessions'),
})

export function apply(ctx: Context, config: FreeHandWorkdirConfig = {}): void {
  const subdir = config.subdir ?? 'work'
  const runsRoot = config.runsRoot
    ? resolve(config.runsRoot)
    : join(resolveDshHome(), 'freehand-sessions')

  if (config.registerWorkspace) {
    ctx.inject(['workspaceRegistry' as never], async (wsCtx) => {
      const registry = wsCtx.get('workspaceRegistry' as never) as WorkspaceRegistry | undefined
      if (!registry) return
      mkdirSync(runsRoot, { recursive: true })
      const ws = (await registry.resolveByPath(runsRoot))
        ?? (await registry.create(runsRoot, config.workspaceTitle ?? 'freehand-sessions'))
      const first = registry.list()[0]
      if (first && first.id !== ws.id) await registry.insertBefore(ws.id, first.id)
    })
  }

  if (config.perTask === false) return

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (source !== 'startup') return undefined
    const freehand = ctx.get('freehand' as never) as FreeHandService | undefined
    const baseDir = config.runsRoot
      ? resolveSessionDir(runsRoot, String(agent.session.id))
      : freehand
        ? freehand.ensureSession(agent.session.id).dir
        : resolveSessionDir(join(resolveDshHome(), 'runs'), String(agent.session.id))
    const taskDir = subdir ? join(baseDir, subdir) : baseDir
    mkdirSync(taskDir, { recursive: true })
    await ctx.workingDirectory.set(agent, taskDir, signal)
    return undefined
  })
}
