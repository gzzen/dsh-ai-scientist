import { addAbortSignal } from 'node:stream'
import { text } from 'node:stream/consumers'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import z from '@deepseek-ai/schemastery'
import { Command } from 'commander'
import { runCycles, type CycleConfig } from './cycle.ts'

export const name = 'cycle-runner'
export const inject = [
  'cmdlineArgs', 'appReady', 'agents', 'agentLoop', 'agentDefaultModel',
  'sessions', 'sessionPersistence', 'freehand', 'tools', 'systemPrompt',
]
export const Config: z<CycleConfig> = z.object({
  maxCycles: z.number().step(1).min(1),
  cyclePrompt: z.string(),
})

export function apply(ctx: Context, config: CycleConfig) {
  const program = new Command()
    .name('dsh --profile cycle')
    .description('Run a task across fresh FreeHand sessions.')
    .option('--max-cycles <n>', 'maximum number of cycles', String(config.maxCycles ?? 3))
    .argument('[task...]', 'task words, or - to read stdin')
    .action((words: string[], options: { maxCycles: string }) => {
      const maxCycles = Number(options.maxCycles)
      if (!/^\d+$/.test(options.maxCycles) || !Number.isSafeInteger(maxCycles) || maxCycles < 1) {
        program.error('error: --max-cycles must be a positive integer')
      }
      if (words.length > 1 && words.includes('-')) program.error('error: - must be the only task argument')
      if (!words.length && process.stdin.isTTY) program.error('error: a task is required')
      const exit = ctx.get('appExit')!
      const controller = new AbortController()
      let running: Promise<void> | undefined
      const start = async () => {
        const task = !words.length || words[0] === '-'
          ? await text(addAbortSignal(controller.signal, process.stdin))
          : words.join(' ')
        const answer = await runCycles(ctx, task, { ...config, maxCycles }, controller.signal)
        process.stdout.write(`${answer}\n`)
      }
      const unsubscribe = ctx.appReady!.onReady(() => {
        running = start().then(() => exit(0), error => {
          console.error('dsh-cycle:', error instanceof Error ? error.message : error)
          exit(1)
        })
      })
      ctx.effect(() => async () => {
        unsubscribe()
        controller.abort()
        await running
      })
    })
  parseCmdline(ctx, program)
}
