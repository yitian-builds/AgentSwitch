import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReviewNote } from '@shared/reviewNotes'
import { githubThreadToNote } from '@shared/reviewNotes'
import { readReviewNotes, removeReviewNotes, resolveReviewNotes, reviewNotesFile, reviewNotesPrompt, writeReviewNotes } from './reviewNotes'

const note: ReviewNote = {
  id: 'a', path: 'src/example.ts', startLine: 2, endLine: 3,
  lineText: ['line one', 'line two'], body: 'Refactor this', createdAt: 1, source: 'local'
}
const empty = { attached: false, notes: [] }
let temp: string
let storage: string
let cwd: string

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'agentswitch-review-'))
  storage = join(temp, 'review-notes')
  cwd = join(temp, 'repo')
  await mkdir(join(cwd, 'src'), { recursive: true })
})

afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

describe('review notes persistence', () => {
  it('round-trips pending and attached notes, removes empty and deleted chats', async () => {
    const state = { attached: true, notes: [note] }
    expect(await readReviewNotes(storage, 'abc')).toEqual(empty)
    expect(await writeReviewNotes(storage, 'abc', state)).toEqual(state)
    expect(await readReviewNotes(storage, 'abc')).toEqual(state)
    expect(await writeReviewNotes(storage, 'abc', { attached: true, notes: [] })).toEqual(empty)
    expect(await readdir(storage)).toEqual([])
    await writeReviewNotes(storage, 'abc', state)
    await removeReviewNotes(storage, 'abc')
    expect(await readReviewNotes(storage, 'abc')).toEqual(empty)
    expect(await readdir(storage)).toEqual([])
  })

  it('orders overlapping writes and deletion by invocation', async () => {
    const first = writeReviewNotes(storage, 'abc', { notes: [note] })
    const second = writeReviewNotes(storage, 'abc', { notes: [{ ...note, body: 'latest' }] })
    const reading = readReviewNotes(storage, 'abc')
    await Promise.all([first, second])
    expect((await reading).notes[0].body).toBe('latest')

    await Promise.all([writeReviewNotes(storage, 'abc', { notes: [note] }), removeReviewNotes(storage, 'abc')])
    expect(await readdir(storage)).toEqual([])
  })

  it.each(['../victim', '/tmp/victim', 'folder/child', 'bad\\id', 'bad\n', ''])(
    'rejects writing for an unsafe thread ID %j', async (id) => {
      const sentinel = join(temp, 'victim.json')
      await writeFile(sentinel, 'untouched')
      expect(reviewNotesFile(storage, id)).toBeNull()
      expect(await readReviewNotes(storage, id)).toEqual(empty)
      await expect(writeReviewNotes(storage, id, { notes: [note] })).rejects.toThrow('bad chat id')
      await removeReviewNotes(storage, id)
      expect(await readFile(sentinel, 'utf8')).toBe('untouched')
    }
  )

  it('returns an empty state for malformed files', async () => {
    await mkdir(storage)
    await writeFile(join(storage, 'abc.json'), '{')
    expect(await readReviewNotes(storage, 'abc')).toEqual(empty)
  })
})

describe('review notes prompt inputs', () => {
  it('reads and relocates real lines with CRLF endings and uses the snapshot if changed or deleted', async () => {
    const file = join(cwd, note.path)
    await writeFile(file, ['one', 'two', ...note.lineText, 'end'].join('\r\n'))
    expect(await resolveReviewNotes(cwd, [note])).toEqual([
      { path: note.path, startLine: 3, endLine: 4, code: note.lineText, body: note.body, outdated: false }
    ])
    await writeFile(file, 'changed\n')
    const [changed] = await resolveReviewNotes(cwd, [note])
    expect(changed).toMatchObject({ outdated: true, startLine: 2, code: note.lineText })
    await rm(file)
    expect(await resolveReviewNotes(cwd, [note])).toEqual([changed])
  })

  it('drops traversal and absolute paths and does not follow links outside the working folder', async () => {
    // A sibling with the same directory prefix also exercises the containment boundary.
    const outside = join(temp, 'repo-other')
    await mkdir(outside)
    await writeFile(join(outside, 'secret.ts'), ['outside', ...note.lineText].join('\n'))
    await symlink(join(outside, 'secret.ts'), join(cwd, 'file-link.ts'))
    await symlink(outside, join(cwd, 'dir-link'))
    const inputs = ['../repo-other/secret.ts', join(outside, 'secret.ts'), 'file-link.ts', 'dir-link/secret.ts']
    const resolved = await resolveReviewNotes(cwd, inputs.map((path, i) => ({ ...note, id: `id-${i}`, path })))
    expect(resolved.map(({ path, outdated }) => [path, outdated])).toEqual([
      ['file-link.ts', true], ['dir-link/secret.ts', true]
    ])
  })

  it('follows an in-project symlink and marks files above the read budget outdated', async () => {
    const target = join(cwd, note.path)
    const link = { ...note, path: 'in-project.ts' }
    await writeFile(target, ['header', ...note.lineText].join('\n'))
    await symlink(target, join(cwd, link.path))
    expect((await resolveReviewNotes(cwd, [link]))[0].outdated).toBe(false)
    await writeFile(target, Buffer.alloc(2 * 1024 * 1024 + 1, 'x'))
    expect((await resolveReviewNotes(cwd, [link]))[0].outdated).toBe(true)
  })

  it('produces no section without valid notes and uses snapshots without a trusted working folder', async () => {
    expect(await reviewNotesPrompt(cwd, [])).toBe('')
    expect(await reviewNotesPrompt(cwd, [{ ...note, path: '..' }])).toBe('')
    expect(await reviewNotesPrompt(null, [note])).toContain('下面是当时的内容')
  })

  it('combines local notes and GitHub review threads within one byte budget', async () => {
    const github = githubThreadToNote({
      id: 'PRRT_1', path: 'src/x.ts', startLine: 1, endLine: 1, lineText: ['x'], outdated: false,
      comments: [{ author: 'alice', body: '长'.repeat(3000), createdAt: '', url: 'https://github.com/o/r/pull/1' }]
    }, 1)
    const prompt = await reviewNotesPrompt(null, [note, github, { ...github, id: 'gh-2' }, { ...github, id: 'gh-3' }])
    expect(prompt).toContain('## 代码批注')
    expect(prompt).toContain('以下是 PR 评审者的意见')
    expect(prompt.indexOf('## 代码批注')).toBeLessThan(prompt.indexOf('## GitHub PR 评审意见'))
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(16_000 + 2)
  })
})
