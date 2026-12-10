import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { StoredThread } from '@shared/chat'
import type { VaultBlobRef } from '@shared/vault'
import { atomicWrite, atomicWriteAsync, threadFile } from './chatStore'

export const vaultStem = (id: string): string => threadFile(id).slice(0, -5)
export const blobDirectory = (chatsDir: string, id: string): string => join(chatsDir, '.blobs', vaultStem(id))
const blobId = (content: string): string => createHash('sha256').update(content).digest('hex').slice(0, 32)
const blobName = /^[a-f0-9]{32}$/

function externalize(thread: StoredThread) {
  const blobs = new Map<string, string>()
  const add = (content: string): VaultBlobRef => {
    const id = blobId(content)
    blobs.set(id, content)
    return { blobId: id, bytes: Buffer.byteLength(content) }
  }
  const messages = thread.messages.map((message) => message.role !== 'assistant' ? message : {
    ...message,
    activity: message.activity.map(({ blobRef: previous, ...entry }) => {
      const content = JSON.stringify(entry.detail)
      if (content && content.length > 8 * 1024 && entry.detail) {
        return { ...entry, detail: { tool: entry.detail.tool, exitCode: entry.detail.exitCode }, blobRef: add(content) }
      }
      // A ref that survived hydration was unreadable at read time: keep it so the blob is not pruned.
      return previous && blobName.test(previous.blobId) ? { ...entry, blobRef: previous } : entry
    }),
    ...(Array.isArray(message.others) ? { others: message.others.map(({ blobRef: previous, ...entry }) =>
      typeof entry.payload === 'string' && entry.payload.length > 4 * 1024
        ? { ...entry, payload: '', payloadLength: entry.payload.length, blobRef: add(JSON.stringify(entry.payload)) }
        : previous && blobName.test(previous.blobId) && !entry.payload ? { ...entry, blobRef: previous } : entry) } : {})
  })
  return { disk: { ...thread, messages }, blobs }
}

export function hasExternalizablePayload(thread: StoredThread): boolean {
  return externalize(thread).blobs.size > 0
}

export function serializeThreadForDisk(thread: StoredThread, chatsDir: string): string {
  const { disk, blobs } = externalize(thread)
  const dir = blobDirectory(chatsDir, thread.id)
  if (blobs.size) mkdirSync(dir, { recursive: true })
  for (const [id, content] of blobs) {
    const path = join(dir, id + '.json')
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path, 'utf8') === content) continue
    atomicWrite(path, content)
  }
  return JSON.stringify(disk)
}

export async function serializeThreadForDiskAsync(thread: StoredThread, chatsDir: string): Promise<string> {
  const { disk, blobs } = externalize(thread)
  const dir = blobDirectory(chatsDir, thread.id)
  if (blobs.size) await mkdir(dir, { recursive: true })
  for (const [id, content] of blobs) {
    const path = join(dir, id + '.json')
    const existing = await lstat(path).catch(() => null)
    if (existing?.isFile() && await readFile(path, 'utf8').catch(() => null) === content) continue
    await atomicWriteAsync(path, content)
  }
  return JSON.stringify(disk)
}

function readBlob(ref: VaultBlobRef, text: string): unknown {
  if (Buffer.byteLength(text) !== ref.bytes || blobId(text) !== ref.blobId) throw new Error('Blob checksum mismatch')
  return JSON.parse(text)
}

function hydrate(thread: StoredThread, lookup: (ref: VaultBlobRef) => unknown, projected: boolean): StoredThread {
  return {
    ...thread,
    messages: thread.messages.map((message) => message.role !== 'assistant' ? message : {
      ...message,
      activity: message.activity.map(({ blobRef, ...entry }) => {
        if (!blobRef) return entry
        if (projected) return { ...entry, detailDeferred: true }
        const detail = lookup(blobRef)
        return detail && typeof detail === 'object' && !Array.isArray(detail)
          ? { ...entry, detail: detail as typeof entry.detail } : { ...entry, blobRef }
      }),
      ...(Array.isArray(message.others) ? { others: message.others.map(({ blobRef, ...entry }) => {
        if (!blobRef || projected) return entry
        const { payloadLength: _length, ...rest } = entry
        const payload = lookup(blobRef)
        return typeof payload === 'string' ? { ...rest, payload } : { ...entry, blobRef }
      }) } : {})
    })
  }
}

function references(thread: StoredThread): Map<string, VaultBlobRef> {
  const refs = new Map<string, VaultBlobRef>()
  for (const message of thread.messages) {
    if (message.role !== 'assistant') continue
    for (const entry of [...message.activity, ...(message.others ?? [])]) {
      if (entry.blobRef && blobName.test(entry.blobRef.blobId)) refs.set(entry.blobRef.blobId, entry.blobRef)
    }
  }
  return refs
}

export function hydrateThread(thread: StoredThread, chatsDir: string): StoredThread {
  return hydrate(thread, (ref) => {
    try {
      if (!blobName.test(ref.blobId)) throw new Error('Invalid blob reference')
      const path = join(blobDirectory(chatsDir, thread.id), ref.blobId + '.json')
      const info = lstatSync(path)
      if (!info.isFile() || info.size !== ref.bytes) throw new Error('Invalid blob file')
      return readBlob(ref, readFileSync(path, 'utf8'))
    } catch {
      console.warn('[vault] unreadable chat blob', ref.blobId)
      return undefined
    }
  }, false)
}

export async function hydrateThreadAsync(thread: StoredThread, chatsDir: string, projected = false): Promise<StoredThread> {
  const refs = references(thread)
  if (!refs.size) return hydrate(thread, () => undefined, projected)
  const contents = new Map<string, unknown>()
  if (!projected) {
    const dir = blobDirectory(chatsDir, thread.id)
    for (const [id, ref] of refs) {
      try {
        const path = join(dir, id + '.json')
        const info = await lstat(path)
        if (!info.isFile() || info.size !== ref.bytes) throw new Error('Invalid blob file')
        contents.set(id, readBlob(ref, await readFile(path, 'utf8')))
      } catch {
        console.warn('[vault] unreadable chat blob', id)
      }
    }
  }
  return hydrate(thread, (ref) => contents.get(ref.blobId), projected)
}

/** Called synchronously after publishing the final chat file, inside the store's serial queue. */
export function pruneThreadBlobs(thread: StoredThread, chatsDir: string): void {
  const dir = blobDirectory(chatsDir, thread.id)
  try {
    const refs = references(thread)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const id = entry.name.slice(0, -5)
      if (entry.isFile() && entry.name.endsWith('.json') && blobName.test(id) && !refs.has(id)) {
        rmSync(join(dir, entry.name), { force: true })
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[vault] could not prune chat blobs')
  }
}
