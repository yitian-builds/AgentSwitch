import type { StoredThread } from '@shared/chat'
import type { ChatStore } from '../chatStore'

const sessions = new WeakMap<ChatStore, { session: number; revision: number }>()

/** Test helper: writes one chat through the renderer save path, opening the store once per instance. */
export async function upsertThread(store: ChatStore, thread: StoredThread, options?: { setActive?: boolean }): Promise<boolean> {
  const entry = sessions.get(store) ?? { session: (await store.open(null, false, true)).session, revision: 0 }
  sessions.set(store, entry)
  entry.revision += 1
  return store.save(entry.session, entry.revision, {
    upserts: [thread], deletes: [], ...(options?.setActive ? { index: { order: [thread.id], activeId: thread.id } } : {})
  })
}
