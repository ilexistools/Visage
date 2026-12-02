import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { badRequest, dataDir, notFound, readJson, withLock, writeJson, writeText } from './store.ts'

export const attachmentId = z.uuid()
export const maxAttachmentCount = 4
const fileLimit = 8_000_000
export const attachmentBudget = 16_000_000
const upload = z.array(z.object({ name: z.string().min(1).max(255), data: z.base64().max(Math.ceil(fileLimit / 3) * 4) })).min(1).max(maxAttachmentCount)

export type Attachment = { id: string; name: string; size: number; kind: 'text' | 'image' | 'pdf' | 'binary'; mediaType: string }

function safeId(value: string) {
  if (!attachmentId.safeParse(value).success) throw badRequest('Invalid chat attachment identifier.')
  return value.toLowerCase()
}

const folder = (conversation: string) => join(dataDir(), 'chat-attachments', safeId(conversation))

export function textFromAttachment(data: Buffer): string {
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
    : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(data)
}

function classify(data: Buffer): Pick<Attachment, 'kind' | 'mediaType'> {
  if (data.subarray(0, 5).toString() === '%PDF-') return { kind: 'pdf', mediaType: 'application/pdf' }
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { kind: 'image', mediaType: 'image/png' }
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return { kind: 'image', mediaType: 'image/jpeg' }
  if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString())) return { kind: 'image', mediaType: 'image/gif' }
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return { kind: 'image', mediaType: 'image/webp' }
  try {
    if (!/[\x00-\x08\x0e-\x1f]/.test(textFromAttachment(data))) return { kind: 'text', mediaType: 'text/plain' }
  } catch { /* binary file */ }
  return { kind: 'binary', mediaType: 'application/octet-stream' }
}

function safeFilename(value: string) {
  const name = value.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim().replace(/\.+$/, '')
  if (!name || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name)) return `attachment_${name}`
  return name
}

function removeFile(path: string) {
  try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export function saveAttachments(conversation: string, input: unknown) {
  const root = folder(conversation)
  const parsed = upload.safeParse(input)
  if (!parsed.success) throw badRequest('Attach up to four files, with at most 8 MB per file.')
  const blobs = parsed.data.map(file => ({ name: safeFilename(file.name), data: Buffer.from(file.data, 'base64') }))
  if (blobs.some(file => file.data.byteLength > fileLimit) || blobs.reduce((total, file) => total + file.data.byteLength, 0) > attachmentBudget) {
    throw badRequest('Attachments may be up to 8 MB each and 16 MB in total.')
  }
  return withLock(root, () => {
    const written: string[] = []
    try {
      return blobs.map(({ name, data }): Attachment => {
        const attachment = { id: randomUUID(), name, size: data.byteLength, ...classify(data) }
        const blob = join(root, `${attachment.id}.bin`)
        const metadata = join(root, `${attachment.id}.json`)
        written.push(blob, metadata)
        writeText(blob, data, 0o600)
        writeJson(metadata, attachment, 0o600)
        return attachment
      })
    } catch (error) {
      for (const path of written) removeFile(path)
      throw error
    }
  })
}

export function getAttachment(conversation: string, id: string): Attachment | null {
  return readJson<Attachment | null>(join(folder(conversation), `${safeId(id)}.json`), null)
}

export function readAttachment(conversation: string, id: string): Buffer {
  try { return readFileSync(join(folder(conversation), `${safeId(id)}.bin`)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound('This attachment is no longer available.')
    throw error
  }
}

export function clearAttachments(conversation: string) {
  const root = folder(conversation)
  return withLock(root, () => {
    let files
    try { files = readdirSync(root) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { cleared: true }; throw error }
    for (const file of files) {
      if (/\.(bin|json)$/.test(file) && attachmentId.safeParse(file.slice(0, file.lastIndexOf('.'))).success) removeFile(join(root, file))
    }
    try { rmdirSync(root) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error }
    return { cleared: true }
  })
}
