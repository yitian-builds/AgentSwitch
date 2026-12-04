import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { queryHistory } from './historySqlite'

it('reads uncheckpointed CLI history rows on a worker without changing the source files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentswitch-test-history-'))
  const source = join(dir, 'source.sqlite')
  const db = new DatabaseSync(source)
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE history (title TEXT); INSERT INTO history VALUES ('last turn');")
    const snapshot = join(dir, 'snapshot')
    await mkdir(snapshot)
    const path = join(snapshot, 'history.sqlite')
    await copyFile(source, path)
    await copyFile(source + '-wal', path + '-wal')
    const originals = await Promise.all([readFile(path), readFile(path + '-wal')])
    const result = await queryHistory<[{ title: string }]>(path, [{
      sql: 'SELECT title FROM history WHERE title = ?',
      args: ['last turn'],
      first: true
    }])
    expect(result).toEqual([{ title: 'last turn' }])
    expect(await Promise.all([readFile(path), readFile(path + '-wal')])).toEqual(originals)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
