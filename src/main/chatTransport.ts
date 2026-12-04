import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { ChatBodyPage, StoredThread } from '@shared/chat'

const compress = promisify(gzip)
const PAGE_BYTES = 192 * 1024
const CURSOR_TTL = 30_000
const MAX_CURSORS = 4

/** Keep large histories out of a single native IPC allocation. Cursors expire if the window reloads. */
export class ChatTransport {
  private readonly cursors = new Map<string, { owner: number; data: Buffer; offset: number; timer: ReturnType<typeof setTimeout> }>()

  async encode(owner: number, thread: StoredThread): Promise<ChatBodyPage> {
    const data = await compress(JSON.stringify(thread), { level: 3 })
    if (data.length <= PAGE_BYTES) return { bytes: new Uint8Array(data), cursor: null }

    while (this.cursors.size >= MAX_CURSORS) this.remove(this.cursors.keys().next().value!)
    const cursor = randomUUID()
    const timer = setTimeout(() => this.remove(cursor), CURSOR_TTL)
    timer.unref()
    this.cursors.set(cursor, { owner, data, offset: 0, timer })
    return this.read(owner, cursor)
  }

  read(owner: number, cursor: string): ChatBodyPage {
    const state = this.cursors.get(cursor)
    if (!state || state.owner !== owner) throw new Error('Chat load expired')
    const end = Math.min(state.data.length, state.offset + PAGE_BYTES)
    const bytes = new Uint8Array(state.data.subarray(state.offset, end))
    state.offset = end
    if (end === state.data.length) {
      this.remove(cursor)
      return { bytes, cursor: null }
    }
    state.timer.refresh()
    return { bytes, cursor }
  }

  private remove(cursor: string): void {
    clearTimeout(this.cursors.get(cursor)?.timer)
    this.cursors.delete(cursor)
  }
}
