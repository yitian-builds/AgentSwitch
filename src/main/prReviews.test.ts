import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PullRequest } from '@shared/types'
import { GITHUB_REVIEW_LIMITS } from '@shared/reviewNotes'
import { hunkTail, parseReviewThreadsPage, readPullRequestReviews } from './prReviews'

vi.mock('./shellEnv', () => ({ getBaseEnv: () => ({ ...process.env }) }))

const pr: PullRequest = {
  number: 12, url: 'https://github.com/example/project/pull/12', host: 'github.com', owner: 'example', repo: 'project',
  headBranch: 'feature', baseBranch: 'main', state: 'open', isDraft: false
}
const sha = 'a'.repeat(40)
const hunk = '@@ -1,3 +1,4 @@\n export function add(a, b) {\n-  return a + b\n+  if (!Number.isFinite(a)) throw new TypeError()\n+  return a + b'

const node = (over: Record<string, unknown> = {}) => ({
  id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'src/math.js', line: 3, startLine: null,
  originalLine: 3, originalStartLine: null, diffSide: 'RIGHT',
  comments: { nodes: [
    { author: { login: 'alice' }, body: 'Check b too', createdAt: '2026-12-08T10:00:00Z', url: 'https://github.com/example/project/pull/12#discussion_r1', diffHunk: hunk },
    { author: { login: 'bob' }, body: 'Agreed', createdAt: '2026-12-08T10:05:00Z', url: 'https://github.com/example/project/pull/12#discussion_r2', diffHunk: hunk }
  ] },
  ...over
})
const page = (nodes: unknown[], next: string | null = null) => JSON.stringify({ data: { repository: { pullRequest: {
  headRefOid: sha, reviewThreads: { pageInfo: { hasNextPage: !!next, endCursor: next }, nodes }
} } } })

describe('review thread parsing', () => {
  it('keeps unresolved threads with their authors and the commented line from the hunk', () => {
    const parsed = parseReviewThreadsPage(page([node()]))
    expect(parsed.headSha).toBe(sha)
    expect(parsed.next).toBeNull()
    expect(parsed.threads).toEqual([{
      id: 'PRRT_1', path: 'src/math.js', startLine: 3, endLine: 3, outdated: false,
      lineText: ['  return a + b'],
      comments: [
        expect.objectContaining({ author: 'alice', body: 'Check b too' }),
        expect.objectContaining({ author: 'bob', body: 'Agreed' })
      ]
    }])
  })

  it('drops resolved threads, unsafe paths, old-side comments and threads without comments', () => {
    const parsed = parseReviewThreadsPage(page([
      node({ id: 'resolved', isResolved: true }),
      node({ id: 'escape', path: '../secrets' }),
      node({ id: 'absolute', path: '/etc/passwd' }),
      node({ id: 'left', diffSide: 'LEFT' }),
      node({ id: 'empty', comments: { nodes: [] } }),
      node({ id: 'kept' })
    ]))
    expect(parsed.threads.map((t) => t.id)).toEqual(['kept'])
  })

  it('marks outdated threads and falls back to the original lines when GitHub no longer maps them', () => {
    const [thread] = parseReviewThreadsPage(page([node({ isOutdated: true, line: null, startLine: null, originalLine: 4, originalStartLine: 3 })])).threads
    expect(thread).toMatchObject({ outdated: true, startLine: 3, endLine: 4, lineText: ['  if (!Number.isFinite(a)) throw new TypeError()', '  return a + b'] })
  })

  it('caps comments, comment length and sanitizes authors and links', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      author: { login: i ? 'x<script>' : null }, body: 'y'.repeat(10_000), createdAt: '', url: i ? 'javascript:alert(1)' : 'https://ok', diffHunk: hunk
    }))
    const [thread] = parseReviewThreadsPage(page([node({ comments: { nodes: many } })])).threads
    expect(thread.comments).toHaveLength(GITHUB_REVIEW_LIMITS.maxComments)
    expect(thread.comments[0]).toMatchObject({ author: 'ghost', url: 'https://ok' })
    expect(thread.comments[1]).toMatchObject({ author: 'xscript', url: '' })
    expect(thread.comments[1].body).toHaveLength(GITHUB_REVIEW_LIMITS.maxCommentBody)
  })

  it('rejects malformed answers instead of showing nothing silently', () => {
    expect(() => parseReviewThreadsPage('not json')).toThrow()
    expect(() => parseReviewThreadsPage(JSON.stringify({ data: { repository: null } }))).toThrow()
  })

  it('reads the commented lines from the end of the diff hunk', () => {
    expect(hunkTail(hunk, 1)).toEqual(['  return a + b'])
    expect(hunkTail('@@ -1 +1 @@\n+one', 3)).toEqual([])
  })
})

describe('reading review threads through gh', () => {
  it('pages with variables (not query interpolation) and stops at the thread cap', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'agentswitch-reviews-'))
    try {
      const repo = join(tmp, 'repo')
      await mkdir(repo)
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
      git('init', '-b', 'feature')
      git('remote', 'add', 'origin', 'https://github.com/example/project.git')
      const view = { number: pr.number, url: pr.url, headRefName: pr.headBranch, baseRefName: pr.baseBranch, state: 'OPEN',
        isDraft: false, isCrossRepository: false, headRepository: { name: pr.repo }, headRepositoryOwner: { login: pr.owner }, headRefOid: sha }
      const pageA = page(Array.from({ length: 50 }, (_, i) => node({ id: `A${i}` })), 'CURSOR1')
      const pageB = page(Array.from({ length: 50 }, (_, i) => node({ id: `B${i}` })), 'CURSOR2')
      await writeFile(join(tmp, 'page-a.json'), pageA)
      await writeFile(join(tmp, 'page-b.json'), pageB)
      vi.stubEnv('PATH', `${tmp}:${process.env.PATH}`)
      vi.stubEnv('FAKE_DIR', tmp)
      await writeFile(join(tmp, 'gh'), `#!/bin/sh
case "$1 $2" in
 'pr view') echo '${JSON.stringify(view)}';;
 'api graphql')
   printf '%s\\n' "$@" >> "$FAKE_DIR/args.log"
   echo '---' >> "$FAKE_DIR/args.log"
   case "$*" in
     *cursor=CURSOR1*) cat "$FAKE_DIR/page-b.json";;
     *) cat "$FAKE_DIR/page-a.json";;
   esac;;
 *) exit 1;;
esac
`, { mode: 0o700 })
      const result = await readPullRequestReviews(tmp, { id: 'chat', title: 'Chat', projectDir: repo, pullRequest: pr })
      expect(result).toMatchObject({ number: 12, url: pr.url, headSha: sha })
      expect(result.threads).toHaveLength(GITHUB_REVIEW_LIMITS.maxThreads)
      const calls = (await readFile(join(tmp, 'args.log'), 'utf8')).split('---\n').filter(Boolean)
      expect(calls).toHaveLength(2)
      expect(calls[0]).toContain('owner=example\n')
      expect(calls[0]).toContain('number=12\n')
      expect(calls[0]).not.toContain('cursor=')
      expect(calls[1]).toContain('cursor=CURSOR1\n')
      expect(calls[0]).toMatch(/query=query\(\$owner: String!/)
    } finally {
      vi.unstubAllEnvs()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
