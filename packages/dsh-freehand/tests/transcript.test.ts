import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import {
  detectImageMediaType,
  dshMessageToTranscriptItem,
  parseTranscriptBytes,
  sha256,
  transcriptItemsToDshMessages,
  writeJsonAtomic,
} from '../src/transcript.ts'

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-freehand-transcript-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('transcript helpers', () => {
  it('writes JSON atomically and parses both wrapped and bare-array formats', () => {
    const dir = makeTempDir()
    const path = join(dir, 'transcript.json')
    const { raw, sha } = writeJsonAtomic(path, {
      items: [{ role: 'user', content: 'hello' }],
    })
    expect(sha).toBe(sha256(raw))
    expect(parseTranscriptBytes(raw)).toEqual([{ role: 'user', content: 'hello' }])

    // Bare array format accepted too
    const bare = Buffer.from(JSON.stringify([{ role: 'user', content: 'bare' }]), 'utf8')
    expect(parseTranscriptBytes(bare)).toEqual([{ role: 'user', content: 'bare' }])

    // Invalid shapes throw
    expect(() => parseTranscriptBytes(Buffer.from('{"items": "bad"}'))).toThrow()
    expect(() => parseTranscriptBytes(Buffer.from('not-json'))).toThrow()
  })

  it('round-trips user, assistant tool-call, and tool-result messages cleanly', async () => {
    const callId = brandString<ToolCallId>('call_1')
    const u = createUserMessage({ content: [{ type: 'text', text: 'do X' }], source: { kind: 'user' } })
    const a = createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'running bash' },
        { type: 'tool-call', id: callId, name: 'bash', arguments: '{"command":"ls"}' },
      ],
      source: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    const t = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'README.md\n[exit 0, 0.1s]' }],
      isError: false,
    })

    const items = [u, a, t].map(m => dshMessageToTranscriptItem(m)).filter(x => x !== null)
    expect(items).toEqual([
      { role: 'user', content: 'do X' },
      {
        role: 'assistant',
        content: 'running bash',
        reasoning: 'thinking',
        tool_calls: [{ id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', call_id: 'call_1', content: 'README.md\n[exit 0, 0.1s]' },
    ])

    const messages = await transcriptItemsToDshMessages(items, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    expect(messages).toHaveLength(3)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[1]?.content.some(b => b.type === 'tool-call' && b.name === 'bash')).toBe(true)
    expect(messages[2]?.role).toBe('tool')
  })

  it('loads image parts from disk paths and data URLs', async () => {
    const dir = makeTempDir()
    const imgPath = join(dir, 'pixel.png')
    writeFileSync(imgPath, TINY_PNG)
    expect(detectImageMediaType(TINY_PNG)).toBe('image/png')

    const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`
    const messages = await transcriptItemsToDshMessages([
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', path: imgPath }] },
      { type: 'image_url', image_url: { url: dataUrl } },
    ], { cwd: dir })

    expect(messages).toHaveLength(2)
    expect(messages[0]?.content.some(b => b.type === 'image' && b.attachment.mediaType === 'image/png')).toBe(true)
    expect(messages[1]?.content.some(b => b.type === 'image' && b.attachment.mediaType === 'image/png')).toBe(true)
  })

  it('preserves file attachment blocks across round-trip conversion', async () => {
    const fileRef = { attachmentId: AttachmentId('sha256-data-csv'), name: 'data.csv', bytes: 42 }
    const userMsg = createUserMessage({
      content: [
        { type: 'text', text: 'Analyze this' },
        { type: 'file', attachment: fileRef },
      ],
      source: { kind: 'user' },
    })

    const item = dshMessageToTranscriptItem(userMsg)
    expect(item).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Analyze this' },
        { type: 'file', attachment_id: 'sha256-data-csv', name: 'data.csv', bytes: 42 },
      ],
    })

    const [restored] = await transcriptItemsToDshMessages([item!])
    expect(restored?.content).toEqual([
      { type: 'text', text: 'Analyze this' },
      { type: 'file', attachment: fileRef },
    ])
  })
})
