import { mkdirSync, appendFileSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_LOG_BYTES = 1024 * 1024

export function writeCrashLog(path: string, event: string, details: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    try {
      if (statSync(path).size >= MAX_LOG_BYTES) renameSync(path, path + '.1')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const detail = details instanceof Error ? details.stack ?? details.message : details
    let serialized: string
    try { serialized = JSON.stringify(detail) ?? 'null' } catch { serialized = '"unserializable"' }
    appendFileSync(path, JSON.stringify({
      time: new Date().toISOString(), event, detail: serialized.slice(0, 8192), memory: process.memoryUsage()
    }) + '\n', { mode: 0o600 })
  } catch (error) {
    console.warn('[crashLog] could not append', (error as NodeJS.ErrnoException).code)
  }
}
