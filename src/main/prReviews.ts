import {
  GITHUB_REVIEW_LIMITS,
  isSafeNotePath,
  type PrReviewComment,
  type PrReviews,
  type PrReviewThread
} from '@shared/reviewNotes'
import { GitHubError } from './githubCli'
import { resolveLinkedPullRequest, type PullRequestThread } from './pullRequest'

/** Review threads of one PR, 50 per page. Only fields we show; comments capped per thread. */
export const REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line startLine originalLine originalStartLine diffSide
          comments(first: ${GITHUB_REVIEW_LIMITS.maxComments}) {
            nodes { author { login } body createdAt url diffHunk }
          }
        }
      }
    }
  }
}`

type Raw = Record<string, unknown>
const obj = (value: unknown): Raw | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : null
const str = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : ''
const lineNo = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** The last `span` new-side lines of a diff hunk (the hunk ends at the commented line). */
export function hunkTail(hunk: string, span: number): string[] {
  const lines = hunk.replace(/\r/g, '').split('\n').filter((line) => line && !line.startsWith('@@') && !line.startsWith('-') && !line.startsWith('\\'))
  const tail = lines.slice(-span).map((line) => line.slice(1))
  return tail.length === span ? tail : []
}

export interface ParsedPage {
  headSha: string
  threads: PrReviewThread[]
  next: string | null
}

/** One GraphQL page → unresolved threads on safe paths. Throws on a malformed answer. */
export function parseReviewThreadsPage(raw: string): ParsedPage {
  let data: Raw | null
  try { data = obj(JSON.parse(raw)) } catch { throw new GitHubError('github', 'Invalid review thread response') }
  const pr = obj(obj(obj(data?.data)?.repository)?.pullRequest)
  const threads = obj(pr?.reviewThreads)
  const nodes = threads?.nodes
  if (!pr || !threads || !Array.isArray(nodes)) throw new GitHubError('github', 'Invalid review thread response')
  const out: PrReviewThread[] = []
  for (const value of nodes) {
    const node = obj(value)
    if (!node || node.isResolved !== false) continue
    const id = str(node.id, 200)
    const path = str(node.path, 1024)
    if (!id || !isSafeNotePath(path) || node.diffSide === 'LEFT') continue
    const outdated = node.isOutdated === true
    const end = lineNo(node.line) ?? lineNo(node.originalLine)
    if (!end) continue
    const start = Math.min(end, lineNo(node.startLine) ?? (node.line == null ? lineNo(node.originalStartLine) : null) ?? end)
    const span = Math.min(end - start + 1, 40)
    const rawComments = obj(node.comments)?.nodes
    const comments: PrReviewComment[] = (Array.isArray(rawComments) ? rawComments : []).slice(0, GITHUB_REVIEW_LIMITS.maxComments).flatMap((item) => {
      const c = obj(item)
      if (!c) return []
      const url = str(c.url, 2048)
      return [{
        author: str(obj(c.author)?.login, 100).replace(/[^\w-]/g, '') || 'ghost',
        body: str(c.body, GITHUB_REVIEW_LIMITS.maxCommentBody),
        createdAt: str(c.createdAt, 64),
        url: /^https:\/\//i.test(url) ? url : ''
      }]
    })
    if (!comments.length) continue
    const hunk = str(obj(Array.isArray(rawComments) ? rawComments[0] : null)?.diffHunk, 64 * 1024)
    out.push({ id, path, startLine: end - span + 1, endLine: end, lineText: hunkTail(hunk, span), outdated, comments })
  }
  const info = obj(threads.pageInfo)
  const next = info?.hasNextPage === true && typeof info.endCursor === 'string' && info.endCursor ? info.endCursor : null
  return { headSha: str(pr.headRefOid, 64), threads: out, next }
}

/** Unresolved review threads of the chat's linked PR (at most 100 threads read). */
export async function readPullRequestReviews(root: string, thread: PullRequestThread): Promise<PrReviews> {
  const linked = await resolveLinkedPullRequest(root, thread)
  const threads: PrReviewThread[] = []
  let headSha = ''
  let cursor: string | null = null
  for (let page = 0; page * 50 < GITHUB_REVIEW_LIMITS.maxThreads; page++) {
    const fields: Record<string, string | number> = { owner: linked.pr.owner, repo: linked.pr.repo, number: linked.pr.number }
    if (cursor) fields.cursor = cursor
    const parsed = parseReviewThreadsPage(await linked.graphql(REVIEW_THREADS_QUERY, fields))
    headSha ||= parsed.headSha
    threads.push(...parsed.threads)
    cursor = parsed.next
    if (!cursor) break
  }
  return { number: linked.pr.number, url: linked.pr.url, headSha, threads }
}
