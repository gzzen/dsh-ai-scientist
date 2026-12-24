import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'node:path'
import {
  AttachmentId,
  type AttachmentStore,
  type ImageAttachmentRef,
  type ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import {
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type ImageBlock,
  type Message,
} from '@deepseek-ai/dsh-llm'
import type {
  FreeHandContentPart,
  FreeHandToolCall,
  FreeHandTranscriptFile,
  FreeHandTranscriptItem,
} from './types.ts'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const EXT_MEDIA: Record<string, ImageMediaType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}
const VALID_IMAGE_TYPES = new Set<ImageMediaType>(Object.values(EXT_MEDIA))

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function writeJsonAtomic(filePath: string, data: unknown): { raw: Buffer; sha: string } {
  mkdirSync(dirname(filePath), { recursive: true })
  const raw = Buffer.from(JSON.stringify(data, null, 1) + '\n', 'utf8')
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, raw)
  renameSync(tmpPath, filePath)
  return { raw, sha: sha256(raw) }
}

export function parseTranscriptBytes(raw: Buffer): FreeHandTranscriptItem[] {
  const parsed: unknown = JSON.parse(raw.toString('utf8'))
  const items = Array.isArray(parsed)
    ? parsed
    : (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as FreeHandTranscriptFile).items))
        ? (parsed as FreeHandTranscriptFile).items
        : null
  if (items === null || !items.every(item => typeof item === 'object' && item !== null && !Array.isArray(item))) {
    throw new Error('expected {"items": [ {...}, ... ]}')
  }
  return items as FreeHandTranscriptItem[]
}

export function detectImageMediaType(bytes: Buffer, filename?: string): ImageMediaType | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return filename ? EXT_MEDIA[extname(filename).toLowerCase()] : undefined
}

export function estimateItemTokens(items: readonly FreeHandTranscriptItem[]): number {
  return Math.round(JSON.stringify(items).length / 4)
}

function blocksToContent(
  blocks: readonly ContentBlock[],
  knownImages?: Map<string, ImageAttachmentRef>,
): string | FreeHandContentPart[] {
  const parts: FreeHandContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text' || block.type === 'reasoning') {
      parts.push({ type: block.type, text: block.text })
    } else if (block.type === 'image') {
      const id = String(block.attachment.attachmentId)
      knownImages?.set(id, block.attachment)
      parts.push({ type: 'image', attachment_id: id, media_type: block.attachment.mediaType })
    } else if (block.type === 'file') {
      parts.push({
        type: 'file',
        attachment_id: String(block.attachment.attachmentId),
        name: block.attachment.name,
        bytes: block.attachment.bytes,
      })
    }
  }
  return parts.length === 1 && parts[0]?.type === 'text' && typeof parts[0].text === 'string'
    ? parts[0].text
    : parts
}

export function dshMessageToTranscriptItem(
  message: Message,
  knownImages?: Map<string, ImageAttachmentRef>,
): FreeHandTranscriptItem | null {
  if (message.role === 'system') return null

  if (message.role === 'user' || message.role === 'developer') {
    return { role: message.role, content: blocksToContent(message.content, knownImages) }
  }

  if (message.role === 'tool') {
    return {
      role: 'tool',
      call_id: String(message.source.callId),
      content: blocksToContent(message.content, knownImages),
      ...(message.isError ? { is_error: true } : {}),
    }
  }

  const texts: string[] = []
  const reasonings: string[] = []
  const toolCalls: FreeHandToolCall[] = []
  for (const block of message.content) {
    if (block.type === 'text') texts.push(block.text)
    else if (block.type === 'reasoning') reasonings.push(block.text)
    else if (block.type === 'tool-call') {
      toolCalls.push({ id: String(block.id), name: block.name, arguments: block.arguments })
    }
  }
  const item: FreeHandTranscriptItem = { role: 'assistant' }
  if (texts.length > 0) item.content = texts.join('')
  if (reasonings.length > 0) item.reasoning = reasonings.join('')
  if (toolCalls.length > 0) item.tool_calls = toolCalls
  return item
}

export interface ConvertToMessagesOptions {
  cwd?: string
  attachments?: AttachmentStore
  knownImages?: Map<string, ImageAttachmentRef>
  provider?: string
  model?: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function extractImageSource(part: Record<string, unknown>): string | undefined {
  const urlField = part.image_url
  return nonEmptyString(part.path)
    ?? nonEmptyString(part.data_url)
    ?? nonEmptyString(typeof urlField === 'object' && urlField !== null ? (urlField as { url?: unknown }).url : urlField)
}

async function resolveImagePart(
  part: Record<string, unknown>,
  options: ConvertToMessagesOptions,
): Promise<ImageBlock> {
  if (typeof part.attachment_id === 'string' && options.knownImages?.has(part.attachment_id)) {
    return { type: 'image', attachment: options.knownImages.get(part.attachment_id)! }
  }

  const src = extractImageSource(part)
  if (!src) {
    throw new Error('image part requires "path", "data_url", "image_url", or known "attachment_id"')
  }

  let bytes: Buffer
  let mediaType: ImageMediaType | undefined
  let displayName: string | undefined

  if (src.startsWith('data:')) {
    const match = src.match(/^data:([^;]+);base64,(.+)$/s)
    if (!match) throw new Error(`unsupported image data URL format: ${src.slice(0, 60)}`)
    bytes = Buffer.from(match[2]!, 'base64')
    const declared = match[1]!.toLowerCase() as ImageMediaType
    mediaType = VALID_IMAGE_TYPES.has(declared) ? declared : detectImageMediaType(bytes)
  } else {
    const resolved = resolve(options.cwd ?? process.cwd(), src)
    bytes = readFileSync(resolved)
    displayName = basename(resolved)
    mediaType = detectImageMediaType(bytes, resolved)
  }

  if (!mediaType) {
    throw new Error('image part must be a valid PNG, JPEG, WebP, or GIF image')
  }

  const ref: ImageAttachmentRef = options.attachments
    ? await options.attachments.saveImage({
        data: new Uint8Array(bytes),
        mediaType,
        ...(displayName ? { name: displayName } : {}),
      })
    : {
        // Fallback ref when no AttachmentStore is mounted (e.g. unit tests).
        attachmentId: AttachmentId(sha256(bytes)),
        mediaType,
        bytes: bytes.length,
        width: 1,
        height: 1,
        ...(displayName ? { name: displayName } : {}),
      }

  options.knownImages?.set(String(ref.attachmentId), ref)
  return { type: 'image', attachment: ref }
}

async function partsToBlocks(
  content: string | FreeHandContentPart[] | undefined,
  options: ConvertToMessagesOptions,
): Promise<ContentBlock[]> {
  if (content === undefined) return []
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return [{ type: 'text', text: String(content) }]

  const blocks: ContentBlock[] = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw) blocks.push({ type: 'text', text: raw })
      continue
    }
    if (typeof raw !== 'object' || raw === null) continue
    const part = raw as Record<string, unknown>
    if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
      blocks.push({ type: part.type, text: part.text })
    } else if (part.type === 'image' || part.type === 'image_url') {
      blocks.push(await resolveImagePart(part, options))
    } else if (
      part.type === 'file'
      && typeof part.attachment_id === 'string'
      && typeof part.name === 'string'
      && typeof part.bytes === 'number'
    ) {
      blocks.push({
        type: 'file',
        attachment: { attachmentId: AttachmentId(part.attachment_id), name: part.name, bytes: part.bytes },
      })
    }
  }
  return blocks
}

export async function transcriptItemsToDshMessages(
  items: readonly FreeHandTranscriptItem[],
  options: ConvertToMessagesOptions = {},
): Promise<Message[]> {
  const messages: Message[] = []
  const provider = options.provider ?? 'freehand'
  const model = options.model ?? 'unknown'

  for (const item of items) {
    // Support top-level standalone image items as instructed in the FreeHand prompt.
    if (item.type === 'image' || item.type === 'image_url') {
      messages.push(createUserMessage({ content: [await resolveImagePart(item, options)], source: { kind: 'user' } }))
      continue
    }

    if (item.role === 'tool') {
      const blocks = await partsToBlocks(item.content, options)
      messages.push(createToolResultMessage({
        callId: ToolCallId(String(item.call_id ?? '')),
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
        isError: item.is_error === true,
      }))
      continue
    }

    if (item.role === 'user' || item.role === 'developer') {
      const blocks = await partsToBlocks(item.content, options)
      if (blocks.length === 0) continue
      const create = item.role === 'user' ? createUserMessage : createDeveloperMessage
      messages.push(create({ content: blocks, source: { kind: 'user' } }))
      continue
    }

    if (item.role === 'assistant') {
      const blocks: ContentBlock[] = []
      if (typeof item.reasoning === 'string' && item.reasoning.length > 0) {
        blocks.push({ type: 'reasoning', text: item.reasoning })
      }
      blocks.push(...await partsToBlocks(item.content, options))
      if (Array.isArray(item.tool_calls)) {
        for (const tc of item.tool_calls) {
          if (!tc || typeof tc.name !== 'string') continue
          blocks.push({
            type: 'tool-call',
            id: ToolCallId(String(tc.id ?? `call_${blocks.length}`)),
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
          })
        }
      }
      if (blocks.length > 0) {
        messages.push(createAssistantMessage({ content: blocks, source: { provider, model } }))
      }
    }
  }

  return messages
}
