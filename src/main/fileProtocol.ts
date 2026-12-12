import { app, protocol } from 'electron'
import { createReadStream, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, parse, sep } from 'node:path'
import { Readable } from 'node:stream'
import { attachmentStoragePath, ensureAttachmentStorage } from './attachmentStorage'

/**
 * `agentswitch-file://f/<base64url(absolute path)>` — read-only access to images and videos inside
 * project folders the user picked (or AgentSwitch workspaces). Every request is checked:
 *   GET only · realpath must stay inside an allowed root (no `..` / symlink escape) ·
 *   media extensions only · size cap · nosniff · HTTP Range streaming for video.
 *   SVG is served with a locked-down CSP (no script, no external loads).
 */

export const FILE_SCHEME = 'agentswitch-file'
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_VIDEO_BYTES = 500 * 1024 * 1024
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif'
}
const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm'
}
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'"

const rootsFile = (): string => join(app.getPath('userData'), 'allowed-roots.json')
let roots: string[] = []
/** Single files the user attached to a message (they may live anywhere): previewable, not their folders. */
const filesFile = (): string => join(app.getPath('userData'), 'allowed-files.json')
let files: string[] = []
const FILES_MAX = 2000

export const attachmentsDir = (userData = app.getPath('userData')): string => attachmentStoragePath(userData)

export const ensureAttachmentsDir = (userData = app.getPath('userData')): string => ensureAttachmentStorage(userData)

export function fileAccessSnapshot(): { roots: string[]; files: string[] } {
  return { roots: [...roots], files: [...files] }
}

/** Must run before app 'ready'. */
export function registerFileScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: FILE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
  ])
}

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)

const allowedReal = (real: string): boolean => roots.some((r) => inside(real, r)) || files.includes(real)

export function isAllowedPath(p: string): boolean {
  if (!isAbsolute(p)) return false
  try {
    return allowedReal(realpathSync(p))
  } catch {
    return false
  }
}

/** Canonical async path used by attachment previews before opening their file handle. */
export async function allowedAttachmentPath(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null
  const real = await realpath(path).catch(() => null)
  return real && allowedReal(real) ? real : null
}

/** The editor receives canonical paths and checks workspace grants separately from attachment grants. */
export function isAllowedEditorWorkspace(realDir: string): boolean {
  return roots.includes(realDir)
}

export function isAllowedEditorAttachment(realPath: string): boolean {
  if (files.includes(realPath)) return true
  try {
    const root = realpathSync(attachmentsDir())
    return roots.includes(root) && realPath !== root && inside(realPath, root)
  } catch {
    return false
  }
}

/** Allow-lists one attached file (resolved through symlinks); persisted, newest kept. */
export function allowFile(p: string): void {
  if (!isAbsolute(p)) return
  let real: string
  try {
    real = realpathSync(p)
  } catch {
    return
  }
  if (files.includes(real)) return
  files = [...files, real].slice(-FILES_MAX)
  try {
    writeFileSync(filesFile(), JSON.stringify(files, null, 2))
  } catch (e) {
    console.warn('[file-protocol] persist files failed', e)
  }
}

/** Adds a folder (resolved through symlinks) to the allowlist; persisted. */
export function allowRoot(dir: string): void {
  let real: string
  try {
    real = realpathSync(dir)
  } catch {
    return
  }
  if (real === parse(real).root || roots.includes(real)) return
  roots.push(real)
  try {
    writeFileSync(rootsFile(), JSON.stringify(roots, null, 2))
  } catch (e) {
    console.warn('[file-protocol] persist roots failed', e)
  }
}

const reply = (status: number, headers?: Record<string, string>): Response => new Response(null, { status, headers })

function parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | 'invalid' {
  const trimmed = rangeHeader.trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) return 'invalid'
  const firstSpec = trimmed.slice(6).split(',')[0]?.trim() ?? ''
  const dashIdx = firstSpec.indexOf('-')
  if (dashIdx < 0 || totalSize <= 0) return 'invalid'
  const startStr = firstSpec.slice(0, dashIdx).trim()
  const endStr = firstSpec.slice(dashIdx + 1).trim()
  if (startStr === '' && endStr === '') return 'invalid'
  if (startStr === '') {
    const suffix = Number(endStr)
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid'
    return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 }
  }
  const start = Number(startStr)
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) return 'invalid'
  if (endStr === '') return { start, end: totalSize - 1 }
  const end = Number(endStr)
  if (!Number.isInteger(end) || end < start) return 'invalid'
  return { start, end: Math.min(end, totalSize - 1) }
}

export function handleFileProtocol(): void {
  try {
    roots = existsSync(rootsFile())
      ? (JSON.parse(readFileSync(rootsFile(), 'utf8')) as string[]).filter((r) =>
        typeof r === 'string' && isAbsolute(r) && r !== parse(r).root)
      : []
  } catch {
    roots = []
  }
  try {
    files = existsSync(filesFile())
      ? (JSON.parse(readFileSync(filesFile(), 'utf8')) as string[]).filter((f) => typeof f === 'string' && isAbsolute(f))
      : []
  } catch {
    files = []
  }
  try {
    allowRoot(ensureAttachmentsDir())
  } catch (error) {
    console.warn('[file-protocol] could not initialize attachments directory', error)
  }
  protocol.handle(FILE_SCHEME, async (req) => {
    if (req.method !== 'GET') return reply(405)
    let p: string
    try {
      p = Buffer.from(new URL(req.url).pathname.slice(1), 'base64url').toString('utf8')
    } catch {
      return reply(400)
    }
    if (!isAbsolute(p) || p.includes('\0')) return reply(400)
    let real: string
    try {
      real = await realpath(p)
    } catch {
      return reply(404)
    }
    const ext = extname(real).toLowerCase()
    const isVideo = ext in VIDEO_MIME
    const mime = VIDEO_MIME[ext] ?? IMAGE_MIME[ext]
    if (!mime) return reply(415)
    if (!allowedReal(real)) return reply(403)
    try {
      const st = await stat(real)
      if (!st.isFile()) return reply(404)
      const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES
      if (st.size > maxBytes) return reply(413)
      const headers: Record<string, string> = {
        'content-type': mime,
        'accept-ranges': 'bytes',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
      if (mime === 'image/svg+xml') headers['content-security-policy'] = SVG_CSP

      const rangeHeader = req.headers.get('range')
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, st.size)
        if (parsed === 'invalid') {
          return reply(416, { 'content-range': `bytes */${st.size}` })
        }
        const chunkLen = parsed.end - parsed.start + 1
        headers['content-range'] = `bytes ${parsed.start}-${parsed.end}/${st.size}`
        headers['content-length'] = String(chunkLen)
        const webStream = Readable.toWeb(createReadStream(real, { start: parsed.start, end: parsed.end })) as ReadableStream
        return new Response(webStream, { status: 206, headers })
      }

      headers['content-length'] = String(st.size)
      if (isVideo) {
        const webStream = Readable.toWeb(createReadStream(real)) as ReadableStream
        return new Response(webStream, { status: 200, headers })
      }
      return new Response(await readFile(real), { headers })
    } catch {
      return reply(500)
    }
  })
}
