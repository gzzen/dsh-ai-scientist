/**
 * FreeHand minimal runtime prompt (~200 words, purely descriptive, zero behavioral rules).
 * Mirrors `microsoft/FreeHand/src/freehand/prompt.md`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { join } from 'node:path'
import {
  FreeHandConfigSchema,
  resolveFreeHandConfig,
  resolveSessionDir,
  type FreeHandConfig,
  type FreeHandService,
} from './types.ts'

export const FREEHAND_IMAGE_PART_EXAMPLE = '{"type": "image", "path": "/abs/path/to/image.png"}'

export const FREEHAND_PROMPT_TEMPLATE = `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as {image_part} to {transcript_path}; you will see it on the next turn.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`

/** Render the FreeHand prompt with concrete transcript path and image-part syntax. */
export function renderFreeHandPrompt(
  transcriptPath: string,
  imagePart: string = FREEHAND_IMAGE_PART_EXAMPLE,
): string {
  return FREEHAND_PROMPT_TEMPLATE
    .replaceAll('{transcript_path}', transcriptPath)
    .replaceAll('{image_part}', imagePart)
}

export const name = 'freehand-prompt'
export const inject = ['systemPrompt']
export const Config = FreeHandConfigSchema

export function apply(ctx: Context, config: FreeHandConfig = {}): void {
  const resolved = resolveFreeHandConfig(config)

  // Suppress optional dynamic runtime context (e.g. time, reminders, workspace hints)
  // so the model sees only the ~200-word FreeHand runtime description.
  ctx.systemPrompt.suppressRuntimeContext()

  ctx.systemPrompt.section({
    name: 'freehand:system',
    order: 0,
    complete: true,
    interpolate: false,
    text: (assembleCtx) => {
      const freehand = ctx.get('freehand' as never) as FreeHandService | undefined
      const sessionId = assembleCtx.session?.id
      const transcriptPath = freehand
        ? freehand.transcriptPathFor(sessionId)
        : sessionId
          ? join(resolveSessionDir(resolved.sessionRoot, sessionId), 'transcript.json')
          : join(resolved.sessionRoot, 'transcript.json')
      return renderFreeHandPrompt(transcriptPath)
    },
  })
}
