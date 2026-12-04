import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import type { StoredThread } from '@shared/chat'
import { ChatTransport } from './chatTransport'
import { chatMetadata } from './chatSummary'

it('keeps each IPC response bounded while roundtripping large bodies without clipping', async () => {
  const transport = new ChatTransport()
  const thread = { id: 'a', messages: [{ content: randomBytes(550_000).toString('base64') }] } as StoredThread
  let page = await transport.encode(1, thread)
  const first = page.cursor
  expect(first).toBeTruthy()
  expect(() => transport.read(2, first!)).toThrow('expired')
  const chunks: Uint8Array[] = []
  while (true) {
    expect(page.bytes.byteLength).toBeLessThanOrEqual(192 * 1024)
    chunks.push(page.bytes)
    if (!page.cursor) break
    page = transport.read(1, page.cursor)
  }
  expect(JSON.parse(gunzipSync(Buffer.concat(chunks)).toString())).toEqual(thread)
  expect(() => transport.read(1, first!)).toThrow('expired')
})

it('counts top-level messages without parsing nested tools, text or other metadata', async () => {
  const input = {
    previous: { messages: [{ old: true }] },
    title: 'Quotes " and end braces }] \\',
    messages: [{ text: 'a," \\ b ]}', detail: { messages: ['nested', 2] } }, { tool: { a: [1, 2] } }],
    updatedAt: 7
  }
  const { json, messageCount } = await chatMetadata(JSON.stringify(input, null, 2).match(/.{1,5}|\n/g)!)
  expect(messageCount).toBe(2)
  expect(JSON.parse(json)).toEqual({ ...input, messages: [] })
  expect((await chatMetadata(['{"messages":[],"id":"empty"}'])).messageCount).toBe(0)
  await expect(chatMetadata(['{"messages":[{"text":"cut'])).rejects.toThrow()
})
