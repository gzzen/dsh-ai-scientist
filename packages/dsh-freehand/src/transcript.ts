/**
 * Bidirectional conversion, atomic I/O, SHA-256 change detection, and image-part
 * loading for FreeHand's editable `transcript.json`.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  AttachmentId,
  AttachmentStore,
  ImageAttachmentRef,
  ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  ImageBlock,
  Message,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  FreeHandContentPart,
  FreeHandToolCall,
  FreeHandTranscriptFile,
  FreeHandTranscriptItem,
} from './types.ts'

/** Compute SHA-256 hex digest of raw bytes or UTF-8 string. */
export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Write JSON atomically (`tmp` + `rename`) and return the exact bytes and SHA-256 hash. */
export function writeJsonAtomic(filePath: string, data: unknown): { raw: Buffer; sha: string } {
  mkdirSync(dirname(filePath), { recursive: true })
  const raw = Buffer.from(JSON.stringify(data, null, 1) + '\n', 'utf8')
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, raw)
  renameSync(tmpPath, filePath)
  return { raw, sha: sha256(raw) }
}

/** Parse and validate `transcript.json` bytes into an array of transcript items. */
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

/** Detect raster image media type from magic bytes or filename extension. */
export function detectImageMediaType(bytes: Buffer, filename?: string): ImageMediaType | undefined {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a'
    || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif'
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (filename) {
    const ext = extname(filename).toLowerCase()
    if (ext === '.png') return 'image/png'
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
    if (ext === '.webp') return 'image/webp'
    if (ext === '.gif') return 'image/gif'
  }
  return undefined
}

/** Rough deterministic token estimate for edit-diff reporting (~4 chars/token). */
export function estimateItemTokens(items: readonly FreeHandTranscriptItem[]): number {
  const chars = JSON.stringify(items).length
  return Math.max(0, Math.round(chars / 4))
}

/** Convert a `dsh` `Message` into a clean, model-editable `FreeHandTranscriptItem`. */
export function dshMessageToTranscriptItem(
  message: Message,
  knownImages?: Map<string, ImageAttachmentRef>,
): FreeHandTranscriptItem | null {
  if (message.role === 'system') return null

  if (message.role === 'user') {
    const parts = blocksToParts(message.content, knownImages)
    if (parts.length === 1 && parts[0]?.type === 'text' && typeof parts[0].text === 'string') {
      return { role: 'user', content: parts[0].text }
    }
    return { role: 'user', content: parts }
  }

  if (message.role === 'developer') {
    const parts = blocksToParts(message.content, knownImages)
    if (parts.length === 1 && parts[0]?.type === 'text' && typeof parts[0].text === 'string') {
      return { role: 'developer', content: parts[0].text }
    }
    return { role: 'developer', content: parts }
  }

  if (message.role === 'assistant') {
    const texts: string[] = []
    const reasonings: string[] = []
    const toolCalls: FreeHandToolCall[] = []
    for (const block of message.content) {
      if (block.type === 'text') texts.push(block.text)
      else if (block.type === 'reasoning') reasonings.push(block.text)
      else if (block.type === 'tool-call') {
        toolCalls.push({
          id: String(block.id),
          name: block.name,
          arguments: block.arguments,
        })
      }
    }
    const item: FreeHandTranscriptItem = { role: 'assistant' }
    if (texts.length > 0) item.content = texts.join('')
    if (reasonings.length > 0) item.reasoning = reasonings.join('')
    if (toolCalls.length > 0) item.tool_calls = toolCalls
    return item
  }

  if (message.role === 'tool') {
    const parts = blocksToParts(message.content, knownImages)
    const content = parts.length === 1 && parts[0]?.type === 'text' && typeof parts[0].text === 'string'
      ? parts[0].text
      : parts
    const item: FreeHandTranscriptItem = {
      role: 'tool',
      call_id: String(message.source.callId),
      content,
    }
    if (message.isError) item.is_error = true
    return item
  }

  return null
}

function blocksToParts(
  blocks: readonly ContentBlock[],
  knownImages?: Map<string, ImageAttachmentRef>,
): FreeHandContentPart[] {
  const parts: FreeHandContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'reasoning') {
      parts.push({ type: 'reasoning', text: block.text })
    } else if (block.type === 'image') {
      const id = String(block.attachment.attachmentId)
      knownImages?.set(id, block.attachment)
      parts.push({
        type: 'image',
        attachment_id: id,
        media_type: block.attachment.mediaType,
      })
    }
  }
  return parts
}

export interface ConvertToMessagesOptions {
  /** Base directory for resolving relative image paths. */
  cwd?: string
  /** Optional `dsh` attachment store for persisting newly added images. */
  attachments?: AttachmentStore
  /** Map of previously seen image attachment refs keyed by `attachmentId`. */
  knownImages?: Map<string, ImageAttachmentRef>
  /** Default provider/model metadata stamped onto assistant messages. */
  provider?: string
  model?: string
}

/** Resolve one image part (`path`, `data:` URL, or `attachment_id`) into a `dsh` `ImageBlock`. */
async function resolveImagePart(
  part: Record<string, unknown>,
  options: ConvertToMessagesOptions,
): Promise<ImageBlock> {
  // 1. Existing attachment reference preserved across edits
  if (typeof part.attachment_id === 'string' && options.knownImages?.has(part.attachment_id)) {
    const ref = options.knownImages.get(part.attachment_id)!
    return { type: 'image', attachment: ref }
  }

  // Extract raw URL or path from any supported FreeHand/OpenAI image part shape
  let rawPath: string | undefined
  let dataUrl: string | undefined

  if (typeof part.path === 'string' && part.path.length > 0) {
    rawPath = part.path
  } else if (typeof part.data_url === 'string' && part.data_url.length > 0) {
    dataUrl = part.data_url
  } else if (part.type === 'image_url') {
    const urlField = part.image_url
    const url = typeof urlField === 'string'
      ? urlField
      : (typeof urlField === 'object' && urlField !== null && typeof (urlField as { url?: unknown }).url === 'string')
          ? (urlField as { url: string }).url
          : undefined
    if (url?.startsWith('data:')) dataUrl = url
    else if (url) rawPath = url
  } else if (part.type === 'input_image' && typeof part.image_url === 'string') {
    if (part.image_url.startsWith('data:')) dataUrl = part.image_url
    else rawPath = part.image_url
  }

  let bytes: Buffer
  let mediaType: ImageMediaType | undefined
  let displayName: string | undefined

  if (dataUrl) {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s)
    if (!match) {
      throw new Error(`unsupported image data URL format: ${dataUrl.slice(0, 60)}`)
    }
    bytes = Buffer.from(match[2]!, 'base64')
    const declared = match[1]!.toLowerCase()
    mediaType = (declared === 'image/png' || declared === 'image/jpeg' || declared === 'image/webp' || declared === 'image/gif')
      ? declared
      : detectImageMediaType(bytes)
  } else if (rawPath) {
    const resolved = isAbsolute(rawPath) ? rawPath : resolve(options.cwd ?? process.cwd(), rawPath)
    bytes = readFileSync(resolved)
    displayName = basename(resolved)
    mediaType = detectImageMediaType(bytes, resolved)
  } else {
    throw new Error('image part requires "path", "data_url", "image_url", or known "attachment_id"')
  }

  if (!mediaType) {
    throw new Error('image part must be a valid PNG, JPEG, WebP, or GIF image')
  }

  let ref: ImageAttachmentRef
  if (options.attachments) {
    ref = await options.attachments.saveImage({
      data: new Uint8Array(bytes),
      mediaType,
      ...(displayName ? { name: displayName } : {}),
    })
  } else {
    // Fallback ref when no AttachmentStore is mounted (e.g., unit tests or lightweight setups).
    ref = {
      attachmentId: brandString<AttachmentId>(sha256(bytes)),
      mediaType,
      bytes: bytes.length,
      width: 1,
      height: 1,
      ...(displayName ? { name: displayName } : {}),
    }
  }
  options.knownImages?.set(String(ref.attachmentId), ref)
  return { type: 'image', attachment: ref }
}

async function partsToBlocks(
  content: string | FreeHandContentPart[] | undefined,
  options: ConvertToMessagesOptions,
): Promise<ContentBlock[]> {
  if (content === undefined) return []
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) {
    return [{ type: 'text', text: String(content) }]
  }
  const blocks: ContentBlock[] = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      if ((raw as string).length > 0) blocks.push({ type: 'text', text: raw })
      continue
    }
    if (typeof raw !== 'object' || raw === null) continue
    const part = raw as Record<string, unknown>
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      if (typeof part.text === 'string') blocks.push({ type: 'text', text: part.text })
    } else if (part.type === 'reasoning') {
      if (typeof part.text === 'string') blocks.push({ type: 'reasoning', text: part.text })
    } else if (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image') {
      blocks.push(await resolveImagePart(part, options))
    }
  }
  return blocks
}

/**
 * Convert editable FreeHand `transcript.json` items back into canonical `dsh` `Message[]`.
 * Supports both FreeHand's native `{ role, content, tool_calls }` objects and OpenAI
 * Responses-style `{ type: 'message' | 'function_call' | 'function_call_output' }` items.
 */
export async function transcriptItemsToDshMessages(
  items: readonly FreeHandTranscriptItem[],
  options: ConvertToMessagesOptions = {},
): Promise<Message[]> {
  const messages: Message[] = []
  const provider = options.provider ?? 'freehand'
  const model = options.model ?? 'unknown'

  for (const item of items) {
    // Support OpenAI Responses-style standalone function_call items
    if (item.type === 'function_call' && typeof item.name === 'string') {
      const callId = brandString<ToolCallId>(String(item.call_id ?? item.id ?? `call_${messages.length}`))
      const argsStr = typeof item.arguments === 'string'
        ? item.arguments
        : JSON.stringify(item.arguments ?? {})
      messages.push(createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: item.name, arguments: argsStr }],
        source: { provider, model },
      }))
      continue
    }

    // Support OpenAI Responses-style function_call_output items
    if (item.type === 'function_call_output' || item.role === 'tool') {
      const callId = brandString<ToolCallId>(String(item.call_id ?? ''))
      const rawContent = item.content !== undefined ? item.content : (item.output ?? '')
      const blocks = await partsToBlocks(rawContent as string | FreeHandContentPart[], options)
      messages.push(createToolResultMessage({
        callId,
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
        isError: item.is_error === true,
      }))
      continue
    }

    // Support top-level standalone image item (e.g. model appended {"type":"image","path":"..."} directly to items)
    if (item.type === 'image' || item.type === 'image_url' || item.type === 'input_image') {
      const imgBlock = await resolveImagePart(item, options)
      messages.push(createUserMessage({
        content: [imgBlock],
        source: { kind: 'user' },
      }))
      continue
    }

    const role = item.role ?? (item.type === 'message' ? 'user' : undefined)

    if (role === 'user') {
      const blocks = await partsToBlocks(item.content, options)
      if (blocks.length === 0) continue
      messages.push(createUserMessage({
        content: blocks,
        source: { kind: 'user' },
      }))
    } else if (role === 'developer') {
      const blocks = await partsToBlocks(item.content, options)
      if (blocks.length === 0) continue
      messages.push(createDeveloperMessage({
        content: blocks,
        source: { kind: 'user' },
      }))
    } else if (role === 'assistant') {
      const blocks: ContentBlock[] = []
      if (typeof item.reasoning === 'string' && item.reasoning.length > 0) {
        blocks.push({ type: 'reasoning', text: item.reasoning })
      }
      const contentBlocks = await partsToBlocks(item.content, options)
      blocks.push(...contentBlocks)
      if (Array.isArray(item.tool_calls)) {
        for (const tc of item.tool_calls) {
          if (!tc || typeof tc.name !== 'string') continue
          blocks.push({
            type: 'tool-call',
            id: brandString<ToolCallId>(String(tc.id ?? `call_${blocks.length}`)),
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
          })
        }
      }
      if (blocks.length === 0) continue
      messages.push(createAssistantMessage({
        content: blocks,
        source: { provider, model },
      }))
    }
  }

  return messages
}
