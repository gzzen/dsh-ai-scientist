import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from './context.ts'
import { resolveSessionDir, resolveSessionRoot } from './types.ts'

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
  const runsRoot = resolveSessionRoot(config.runsRoot)

  if (config.registerWorkspace) {
    ctx.inject(['workspaceRegistry'], async (wsCtx) => {
      const registry = wsCtx.workspaceRegistry
      mkdirSync(runsRoot, { recursive: true })
      const ws = await registry.create(runsRoot, config.workspaceTitle ?? 'freehand-sessions')
      const first = registry.list()[0]
      if (first && first.id !== ws.id) await registry.insertBefore(ws.id, first.id)
    })
  }

  if (config.perTask === false) return

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (source !== 'startup') return undefined
    const freehand = ctx.get('freehand')
    const baseDir = config.runsRoot
      ? resolveSessionDir(runsRoot, String(agent.session.id))
      : freehand
        ? freehand.ensureSession(agent.session.id).dir
        : resolveSessionDir(dshHomePath('runs'), String(agent.session.id))
    const taskDir = subdir ? join(baseDir, subdir) : baseDir
    mkdirSync(taskDir, { recursive: true })
    await ctx.workingDirectory.set(agent, taskDir, signal)
    return undefined
  })
}
