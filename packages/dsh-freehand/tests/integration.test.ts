/**
 * End-to-end Cordis integration tests for `@dsh-ai-scientist/dsh-freehand`
 * layered over built-in `dsh` components (`dsh-system-prompt`, `dsh-tool-bash`,
 * `dsh-bash-local`, `dsh-shell-env`, `dsh-token-meter`, `dsh-working-directory`,
 * `dsh-agent-loop`).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import FreeHandContextService from '../src/context.ts'
import { bashCall, cleanups, createTestHarness, errorReply, textReply } from './harness.ts'

// Valid 1x1 PNG for image viewing test
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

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

  it('does not hijack auxiliary non-agent-loop llm.stream calls inside an agent initiator scope', async () => {
    const { ctx, adapter } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) return bashCall('call_aux', 'echo ok')
      return textReply('DONE')
    })

    const sessionId = brandString<SessionId>('session-aux-call')
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'MAIN_CONVERSATION_PROMPT' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    // Trigger an auxiliary LLM request (e.g. title generation) inside the agent's initiator scope.
    await ctx.agents.withInitiator(handle.agent, async () => {
      for await (const _chunk of ctx.llm.stream({
        provider: 'fake',
        model: 'deepseek-flash',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'AUX_TITLE_PROMPT' }], source: { kind: 'user' } })],
      })) {
        // drain
      }
    })

    const auxReqText = JSON.stringify(adapter.requests.at(-1)!.messages)
    expect(auxReqText).toContain('AUX_TITLE_PROMPT')
    expect(auxReqText).not.toContain('MAIN_CONVERSATION_PROMPT')
  })

  it('shares shellEnv across concurrent isolated preset scopes and survives first scope disposal', async () => {
    const { ctx, adapter, sessionRoot } = await createTestHarness((options) => {
      const text = JSON.stringify(options.messages)
      if (!text.includes('TRANSCRIPT=')) {
        return bashCall(`call_${adapter.requests.length}`, 'echo "TRANSCRIPT=$DSH_TRANSCRIPT_PATH"')
      }
      return textReply('OK')
    }, { withContext: false, withMeter: false })

    const mountIsolated = (agentCtx: Context) => {
      const scope = agentCtx.isolate('freehand')
      scope.plugin(FreeHandContextService, { sessionRoot })
    }

    const s1 = brandString<SessionId>('session-iso-1')
    const s2 = brandString<SessionId>('session-iso-2')
    const h1 = await ctx.agents.create({
      sessionId: s1,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
      setup: mountIsolated,
    })
    const h2 = await ctx.agents.create({
      sessionId: s2,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
      setup: mountIsolated,
    })
    cleanups.push(() => h2.dispose())

    h1.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run1' }], source: { kind: 'user' } }))
    h2.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run2' }], source: { kind: 'user' } }))
    await Promise.all([h1.agent.whenIdle(), h2.agent.whenIdle()])

    const allReqs = adapter.requests.map(r => JSON.stringify(r.messages)).join('\n')
    expect(allReqs).toContain(`TRANSCRIPT=${join(sessionRoot, 'session-iso-1', 'transcript.json')}`)
    expect(allReqs).toContain(`TRANSCRIPT=${join(sessionRoot, 'session-iso-2', 'transcript.json')}`)

    // Dispose scope 1; scope 2 must keep receiving $DSH_TRANSCRIPT_PATH after handover.
    await h1.dispose()
    const beforeCount = adapter.requests.length
    h2.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run2-after-dispose' }], source: { kind: 'user' } }))
    await h2.agent.whenIdle()

    // Use a fresh tool call on s2 by checking shellEnv directly on the surviving scope.
    const env = ctx.shellEnv.collect({ agent: h2.agent } as never)
    expect(env.DSH_TRANSCRIPT_PATH).toBe(join(sessionRoot, 'session-iso-2', 'transcript.json'))
    expect(adapter.requests.length).toBeGreaterThan(beforeCount)
  })

  it('reverts cleanly with one accurate note when an edited transcript references a missing image', async () => {
    const sessionId = brandString<SessionId>('session-missing-img')

    const { ctx, adapter } = await createTestHarness((_options, callIndex) => {
      if (callIndex === 0) {
        return bashCall(
          'call_bad_img',
          `python3 -c '
import json, os
p = os.environ["DSH_TRANSCRIPT_PATH"]
d = json.load(open(p))
d["items"].append({"type": "image", "path": "does-not-exist.png"})
json.dump(d, open(p, "w"))
'`,
        )
      }
      return textReply('RECOVERED')
    })

    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fake', model: 'deepseek-flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'KEEP_THIS_PROMPT' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    const req1Text = JSON.stringify(adapter.requests[1]!.messages)
    expect(req1Text).toContain('KEEP_THIS_PROMPT')
    expect(req1Text).toContain('failed to prepare edited transcript')
    expect(req1Text).not.toContain('rejected by the API')
  })
})
