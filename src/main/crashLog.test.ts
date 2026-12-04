import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { writeCrashLog } from './crashLog'

it('records time, failure and RSS, and keeps one bounded prior log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-crash-log-'))
  const path = join(dir, 'logs', 'crash.log')
  try {
    writeCrashLog(path, 'render-process-gone', { reason: 'crashed' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      time: expect.any(String), event: 'render-process-gone', detail: '{"reason":"crashed"}',
      memory: { rss: expect.any(Number) }
    })
    writeFileSync(path, 'x'.repeat(1024 * 1024))
    writeCrashLog(path, 'uncaughtException', new Error('test'))
    expect(readFileSync(path + '.1').length).toBe(1024 * 1024)
    expect(JSON.parse(readFileSync(path, 'utf8')).detail).toContain('Error: test')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
