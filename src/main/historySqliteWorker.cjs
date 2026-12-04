const { access, copyFile, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { basename, join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { parentPort, workerData } = require('node:worker_threads')

const { path, queries } = workerData

function queryDatabase(filename, readOnly) {
  const db = new DatabaseSync(filename, { readOnly })
  try {
    return queries.map(({ sql, args = [], first }) => {
      const statement = db.prepare(sql)
      return first ? statement.get(...args) ?? null : statement.all(...args)
    })
  } finally {
    db.close()
  }
}

async function readDatabase() {
  await access(path)
  try {
    return queryDatabase(path, true)
  } catch {
    // SQLite may need a writable shared-memory file to read a WAL-mode database.
    const temporary = await mkdtemp(join(tmpdir(), 'agentswitch-hist-'))
    try {
      const copy = join(temporary, basename(path))
      await copyFile(path, copy)
      await copyFile(path + '-wal', copy + '-wal').catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      return queryDatabase(copy, false)
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
}

void readDatabase().then(
  (rows) => parentPort.postMessage(rows),
  () => parentPort.postMessage(null)
)
