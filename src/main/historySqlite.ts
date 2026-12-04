/// <reference types="vite/client" />

import type { SQLInputValue } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import source from './historySqliteWorker.cjs?raw'
import { limitConcurrency } from './ioLimit'

interface HistoryQuery {
  sql: string
  args?: SQLInputValue[]
  first?: boolean
}

const runQuery = limitConcurrency(4)

/** Query native CLI databases off the Electron main thread, including SQLite's synchronous pager. */
export function queryHistory<T extends readonly unknown[]>(path: string, queries: readonly HistoryQuery[]): Promise<T | null> {
  return runQuery(() => new Promise<T | null>((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(source, { eval: true, workerData: { path, queries } })
    } catch {
      resolve(null)
      return
    }
    let reply: T | null = null
    const deadline = setTimeout(() => { void worker.terminate().catch(() => {}) }, 15_000)
    worker.once('message', (value: T | null) => { reply = value })
    worker.once('error', () => {})
    // Hold the concurrency slot until the worker closes the database and its handles.
    worker.once('exit', () => {
      clearTimeout(deadline)
      resolve(reply)
    })
  }))
}
