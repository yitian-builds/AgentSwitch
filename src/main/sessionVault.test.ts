import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { upsertThread } from './__fixtures__/upsertThread'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, StoredThread, UserMessage } from '@shared/chat'
import { reduceVaultChatAction } from '@shared/vaultReducer'
import { atomicWrite, ChatStore } from './chatStore'
import { diffEngineTurns, SessionVault } from './sessionVault'
import { buildThreadBundleFromStore } from './threadTransferCore'
import { blobDirectory } from './vaultBlobs'

vi.mock('electron', () => ({ app: { getPath: () => '/synthetic/app-data' } }))

const { profiles } = vi.hoisted(() => ({ profiles: [] as Array<{ id: string; kind: string; configDir: string }> }))
vi.mock('./profiles', async (original) => ({
  ...(await original<typeof import('./profiles')>()), listConfigs: () => profiles
}))

const epoch = Date.parse('2025-01-01T00:00:00Z')
const agent = { profileId: 'claude-example', name: 'Example', kind: 'claude' as const, model: null }
const detail = { tool: 'Write', diff: '虚构内容🙂'.repeat(2200) }
const payload = 'synthetic output 🔍'.repeat(500)
const assistant: AssistantMessage = {
  role: 'assistant', id: 'reply', turnId: 'turn', agent, content: 'Visible reply',
  actualModel: null, dispatchedBy: null, status: 'done', activity: [{ type: 'write', target: 'example.txt', detail }],
  others: [{ kind: 'synthetic', payload }], thinking: null, usage: null, outputs: [], error: null,
  notices: [], review: false, retry: 0, verdict: null, startedAt: epoch + 1000, endedAt: epoch + 2000
}
const user: UserMessage = {
  role: 'user', id: 'question', turnId: 'turn', driver: agent, attachments: [], mentions: [],
  text: 'Please inspect the example.', createdAt: epoch + 500
}
const chat: StoredThread = {
  id: 'example', title: 'Example chat', projectDir: null, workdir: null, participants: [],
  driver: agent, messages: [user, assistant], activeTurn: null, pause: null, createdAt: epoch, updatedAt: epoch + 2000
}
let root: string
let chats: string
let store: ChatStore

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentswitch-session-vault-'))
  chats = join(root, 'chats')
  store = new ChatStore(root)
  profiles.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe('Session Vault', () => {
  it('does not publish invalid staged JSON over a valid file', () => {
    const path = join(root, 'example.json')
    atomicWrite(path, '{"value":"original"}')
    expect(() => atomicWrite(path, '{"value":')).toThrow()
    expect(readFileSync(path, 'utf8')).toBe('{"value":"original"}')
    expect(readdirSync(root)).toEqual(['example.json'])
  })

  it('isolates the damaged original and restores the newest valid snapshot on startup', async () => {
    await upsertThread(store, chat, { setActive: true })
    const old = await store.vault.takeSnapshot(chat.id, 'manual')
    vi.spyOn(Date, 'now').mockReturnValue(old.createdAt + 1000)
    await upsertThread(store, { ...chat, title: 'New title' })
    const damagedSnapshot = await store.vault.takeSnapshot(chat.id, 'manual')
    writeFileSync(join(root, 'vault', 'snapshots', chat.id, damagedSnapshot.id + '.json.gz'), 'broken')
    writeFileSync(join(chats, 'example.json'), '{"id":')
    const reopened = new ChatStore(root)
    expect((await reopened.open(null, false)).threads[0]?.title).toBe(chat.title)
    expect(reopened.vault.recoveryNotices()).toEqual([{ threadId: chat.id, snapshotId: old.id }])
    const quarantine = join(root, 'vault', 'corrupted')
    const [original] = readdirSync(quarantine)
    expect(readFileSync(join(quarantine, original), 'utf8')).toBe('{"id":')
    expect(await reopened.detail(chat.id, assistant.id, 0, 'activity')).toEqual(detail)
  })

  it('leaves a damaged chat in place when no valid snapshot exists, and never touches parsable files', async () => {
    mkdirSync(chats)
    writeFileSync(join(chats, 'example.json'), '{"id":')
    writeFileSync(join(chats, 'other.json'), JSON.stringify({ id: 'other', title: 'x', messages: [{ role: 'future' }] }))
    await new ChatStore(root).open(null, false)
    expect(readFileSync(join(chats, 'example.json'), 'utf8')).toBe('{"id":')
    expect(existsSync(join(chats, 'other.json'))).toBe(true)
    expect(existsSync(join(root, 'vault', 'corrupted'))).toBe(false)
  })

  it('keeps a blob that was unreadable at read time instead of pruning it on the next save', async () => {
    await upsertThread(store, chat, { setActive: true })
    const dir = blobDirectory(chats, chat.id)
    const [blob] = readdirSync(dir).filter((name) => name.endsWith('.json'))
    const original = readFileSync(join(dir, blob), 'utf8')
    writeFileSync(join(dir, blob), 'x')
    const reopened = new ChatStore(root)
    const loaded = await reopened.loadThread(chat.id, true)
    await upsertThread(reopened, { ...loaded!, title: 'Renamed' })
    writeFileSync(join(dir, blob), original)
    expect(readdirSync(dir)).toContain(blob)
    expect(readFileSync(join(chats, 'example.json'), 'utf8')).toContain(blob.slice(0, -5))
    expect(await new ChatStore(root).detail(chat.id, assistant.id, 0, 'activity')).toEqual(detail)
  })

  it('round-trips externalized Unicode and keeps export, projected detail and search compatible', async () => {
    mkdirSync(chats)
    writeFileSync(join(chats, 'example.json'), JSON.stringify(chat))
    const before = await buildThreadBundleFromStore(store, [chat.id], new Map(), epoch)
    const { session } = await store.open(null, false)
    expect(await store.save(session, 1, { upserts: [chat], deletes: [] })).toBe(true)
    const reopened = new ChatStore(root)
    const disk = readFileSync(join(chats, 'example.json'), 'utf8')
    expect(disk).toContain('blobRef')
    expect(disk).not.toContain(payload)
    const projected = (await reopened.open(null, false)).threads[0].messages[1]
    expect(projected).toMatchObject({ activity: [{ detailDeferred: true, detail: { tool: 'Write' } }],
      others: [{ payload: '', payloadLength: payload.length }] })
    expect(JSON.stringify(projected)).not.toContain('blobRef')
    expect(await reopened.detail(chat.id, assistant.id, 0, 'activity')).toEqual(detail)
    expect(await reopened.detail(chat.id, assistant.id, 0, 'other')).toBe(payload)
    expect(JSON.stringify(await buildThreadBundleFromStore(reopened, [chat.id], new Map(), epoch))).toBe(JSON.stringify(before))
    expect((await reopened.searchMessages('Visible reply')).map((hit) => hit.chatId)).toEqual([chat.id])
    expect(await reopened.searchMessages('synthetic output')).toEqual([])
  })

  it('keeps referenced blobs and falls back safely for damaged data', async () => {
    const { session } = await store.open(null, false)
    const second = { ...assistant, id: 'reply-2', others: [] }
    await store.save(session, 1, { upserts: [{ ...chat, messages: [...chat.messages, second] }], deletes: [] })
    const dir = blobDirectory(chats, chat.id)
    expect(readdirSync(dir)).toHaveLength(2)
    await store.save(session, 2, { upserts: [{ ...chat, messages: [second] }], deletes: [] })
    const [stillReferenced] = readdirSync(dir)
    expect(readdirSync(dir)).toHaveLength(1)
    writeFileSync(join(dir, stillReferenced), '{}')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await new ChatStore(root).detail(chat.id, second.id, 0, 'activity')).toEqual({ tool: 'Write' })
  })

  it('takes a pre-migration snapshot before externalizing a large legacy file', async () => {
    const legacy = { ...chat, messages: [{ ...assistant, others: [{ kind: 'large', payload: 'a'.repeat(2_100_000) }] }] }
    mkdirSync(chats)
    writeFileSync(join(chats, 'example.json'), JSON.stringify(legacy))
    await store.loadThread(chat.id)
    expect(store.vault.snapshots(chat.id)).toEqual([expect.objectContaining({ reason: 'pre-recovery' })])
    expect(store.vault.stats(chat.id).mainBytes).toBeLessThan(2000)
    expect(JSON.stringify(await store.loadThread(chat.id, true))).toBe(JSON.stringify(legacy))
  })

  it('deduplicates snapshots and evicts by byte quota across chats', async () => {
    const quota = Buffer.byteLength(JSON.stringify(chat))
    const vault = new SessionVault(root, async (id) => ({ ...chat, id }), undefined, quota)
    const old = await vault.takeSnapshot(chat.id, 'auto-turn')
    expect(await vault.takeSnapshot(chat.id, 'auto-turn')).toEqual(old)
    const smallVault = new SessionVault(root, async (id) => ({ ...chat, id }), undefined, old.bytes + 24)
    vi.spyOn(Date, 'now').mockReturnValue(old.createdAt + 1000)
    await smallVault.takeSnapshot('another', 'auto-turn')
    expect(smallVault.snapshots(chat.id)).toEqual([])
    expect(smallVault.snapshots('another')).toHaveLength(1)
  })

  it('debounces automatic snapshots until after the completed turn is saved', async () => {
    vi.useFakeTimers()
    let current = chat
    const vault = new SessionVault(root, async () => current)
    vault.scheduleSnapshot(chat.id)
    await vi.advanceTimersByTimeAsync(3000)
    current = { ...chat, title: 'Final saved conversation' }
    vault.scheduleSnapshot(chat.id)
    await vi.advanceTimersByTimeAsync(4999)
    expect(vault.snapshots(chat.id)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(vault.snapshots(chat.id)).toEqual([expect.objectContaining({ reason: 'auto-turn' })])
    const restored = await vault.prepareRestore(chat.id, vault.snapshots(chat.id)[0].id)
    expect(restored.title).toBe(current.title)
  })

  it('retains ten regular and three protected snapshots and restores through a prepared plan', async () => {
    let ts = epoch
    vi.spyOn(Date, 'now').mockImplementation(() => ++ts)
    let current = chat
    const vault = new SessionVault(root, async () => current)
    for (let i = 0; i < 17; i++) {
      current = { ...chat, title: 'Version ' + i }
      await vault.takeSnapshot(chat.id, i < 4 ? 'pre-recovery' : 'auto-turn')
    }
    const snapshots = vault.snapshots(chat.id)
    expect(snapshots).toHaveLength(13)
    expect(snapshots.filter((m) => m.reason === 'pre-recovery')).toHaveLength(3)
    const result = await vault.prepareRestore(chat.id, snapshots.at(-1)!.id)
    expect(result.title).toBe('Version 1')
    expect(current.title).toBe('Version 16')
    expect(vault.snapshots(chat.id)[0].reason).toBe('pre-recovery')
  })

  it.each(['zip', 'json'])('imports %s backups without updating the current chat', async (format) => {
    await upsertThread(store, chat)
    const path = join(root, 'backup.' + format)
    await store.vault.exportVault([chat.id], path)
    const other = new ChatStore(join(root, 'recipient'))
    await upsertThread(other, { ...chat, title: 'Recipient copy' })
    expect(await other.vault.importVault(path)).toBe(1)
    expect(await other.vault.importVault(path)).toBe(0)
    expect((await other.loadThread(chat.id, true))?.title).toBe('Recipient copy')
    const [snapshot] = other.vault.snapshots(chat.id)
    expect((await other.vault.prepareRestore(chat.id, snapshot.id)).title).toBe(chat.title)
  })

  it.each(['claude', 'codex'] as const)('reconciles the bound %s log read-only and prepares an idempotent repair', async (kind) => {
    const engine = { ...agent, profileId: kind + '-example', kind }
    const sessionId = 'vault-' + kind
    const home = join(root, kind)
    const dir = kind === 'claude' ? join(home, 'projects', 'example-project') : join(home, 'sessions', '2025', '01', '01')
    mkdirSync(dir, { recursive: true })
    const source = join(dir, sessionId + '.jsonl')
    const fixture = readFileSync(join(import.meta.dirname, '__fixtures__', 'session-vault', sessionId + '.jsonl'))
    writeFileSync(source, fixture)
    profiles.push({ id: engine.profileId, kind, configDir: home }, { id: 'kiro-example', kind: 'kiro', configDir: home })
    mkdirSync(join(root, 'threads'))
    writeFileSync(join(root, 'threads', 'example.json'), JSON.stringify({
      sessions: { [engine.profileId]: sessionId, 'kiro-example': 'other' },
      priorSessions: [[engine.profileId, sessionId]]
    }))
    const thread = { ...chat, messages: [{ ...user, driver: engine }, { ...assistant, agent: engine }] }
    await upsertThread(store, thread)
    const diff = await store.vault.reconcileThread(chat.id)
    expect(diff.sources).toMatchObject([
      { status: 'ok', sourcePath: source, missingTurns: [{ role: 'assistant', text: 'Recovered ' + (kind === 'claude' ? 'Claude' : 'Codex') + ' reply' }] },
      { status: 'unsupported' }
    ])
    expect(diff.totalMissingTurns).toBe(1)
    // The project overview reads this cached count instead of rescanning engine logs.
    expect(store.vault.knownMissingTurns(chat.id)).toBe(1)
    expect(store.vault.knownMissingTurns('never-checked')).toBe(0)
    const recovery = await store.vault.prepareRecovery(chat.id)
    expect(store.vault.knownMissingTurns(chat.id)).toBe(0)
    expect(store.vault.snapshots(chat.id)[0]).toMatchObject({ id: recovery.snapshotId, reason: 'pre-recovery' })
    expect((await store.loadThread(chat.id, true))?.messages).toHaveLength(2)
    const action = { kind: 'vault-insert-messages' as const, messages: recovery.messages, at: epoch + 5000 }
    const applied = reduceVaultChatAction(thread, action)
    expect(applied.messages).toHaveLength(3)
    expect(reduceVaultChatAction(applied, action)).toBe(applied)
    expect(reduceVaultChatAction({ ...thread, activeTurn: 'ongoing' }, action).messages).toHaveLength(2)
    expect(readFileSync(source)).toEqual(fixture)
    expect(diffEngineTurns([], [{ role: 'user', text: 'History', at: epoch }], engine.profileId, sessionId)).toEqual([])
  })

  it('moves vault data out of the active store only after an explicit successful chat deletion', async () => {
    const { session } = await store.open(null, false)
    await store.save(session, 1, { upserts: [chat], deletes: [] })
    await store.vault.takeSnapshot(chat.id, 'manual')
    await store.save(session, 2, { upserts: [], deletes: [chat.id] })
    expect(existsSync(blobDirectory(chats, chat.id))).toBe(false)
    expect(store.vault.snapshots(chat.id)).toEqual([])
    const deleted = join(root, 'vault', 'deleted')
    expect(readdirSync(join(deleted, readdirSync(deleted)[0])).sort()).toEqual(['blobs', 'snapshots'])
  })
})
