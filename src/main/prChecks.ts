import type { PullRequest, PullRequestCheck, PullRequestChecks, PullRequestChecksUpdate } from '@shared/types'
import { GitHubError } from './githubCli'
import { resolveLinkedPullRequest, type PullRequestThread } from './pullRequest'

const MINUTE = 60_000
export const PUSH_WINDOW = 24 * 60 * MINUTE
export const MAX_CHECK_POLLS = 5
const buckets = new Set(['pass', 'fail', 'pending', 'skipping', 'cancel'])

export function checkPollDelay(snapshot: PullRequestChecks, since: number, now: number): number | null {
  if (!snapshot.checks.length) return now - since < 2 * MINUTE ? 30_000 : null
  if (!snapshot.checks.some((check) => check.bucket === 'pending')) return null
  return now - since >= 30 * MINUTE ? 2 * MINUTE : 30_000
}

export function actionsRunId(link: string, pr: Pick<PullRequest, 'host' | 'owner' | 'repo'>): string | null {
  const url = httpsUrl(link)
  if (!url || url.host !== pr.host) return null
  const match = /^\/([^/]+)\/([^/]+)\/actions\/runs\/([0-9]{1,20})(?:\/job\/[0-9]{1,20})?\/?$/.exec(url.pathname)
  return match && match[1].toLowerCase() === pr.owner.toLowerCase() && match[2].toLowerCase() === pr.repo.toLowerCase() ? match[3] : null
}

function httpsUrl(raw: string): URL | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password ? url : null
  } catch { return null }
}

export function parseChecks(raw: string, pr: PullRequest): PullRequestCheck[] {
  const rows: unknown = JSON.parse(raw)
  if (!Array.isArray(rows)) throw new GitHubError('github', 'Invalid check list')
  return rows.flatMap((row) => {
    if (!row || typeof row.name !== 'string' || !buckets.has(row.bucket)) return []
    const field = (key: string, limit: number) => typeof row[key] === 'string' ? row[key].slice(0, limit) : ''
    const link = httpsUrl(field('link', 2048))?.href ?? ''
    return [{
      name: field('name', 250), workflow: field('workflow', 250), bucket: row.bucket,
      link, startedAt: field('startedAt', 64), completedAt: field('completedAt', 64),
      actions: !!actionsRunId(link, pr)
    }]
  })
}

export async function readPullRequestChecks(root: string, thread: PullRequestThread) {
  const linked = await resolveLinkedPullRequest(root, thread)
  const raw = await linked.run(['pr', 'checks', String(linked.pr.number), '--json',
    'name,state,bucket,link,workflow,startedAt,completedAt'], { accept: [1, 8] }).catch((error: unknown) => {
    if (error instanceof GitHubError && /no checks reported/i.test(error.message)) return '[]'
    throw error
  })
  const latest = await resolveLinkedPullRequest(root, thread)
  if (latest.pr.headOid !== linked.pr.headOid || latest.selector !== linked.selector) throw new GitHubError('changed')
  return {
    number: latest.pr.number, url: latest.pr.url, headSha: latest.pr.headOid,
    checks: parseChecks(raw, latest.pr)
  } satisfies PullRequestChecks
}

interface Poll {
  since: number
  next: number
  expectedHead?: string
  snapshot: PullRequestChecks | null
}

export function eligibleChecks(active: string | null, pushed: Readonly<Record<string, number>>, now: number): string[] {
  const recent = Object.entries(pushed).filter(([id, at]) => id !== active && at <= now && now - at < PUSH_WINDOW)
    .sort((a, b) => b[1] - a[1]).map(([id]) => id)
  return (active ? [active, ...recent] : recent).slice(0, MAX_CHECK_POLLS)
}

export const completionKey = (snapshot: PullRequestChecks) => `${snapshot.url}:${snapshot.headSha}`

export class PrChecksPoller {
  private active: string | null = null
  private readonly polls = new Map<string, Poll>()
  private readonly running = new Set<string>()

  constructor(private readonly io: {
    now: () => number
    read: (id: string) => Promise<PullRequestChecks>
    publish: (update: PullRequestChecksUpdate) => void
    pushed: Record<string, number>
    notified: Set<string>
    save: () => void
  }) {}

  watch(id: string | null) {
    this.active = id
    if (id) this.wake(id)
  }

  push(id: string, head?: string) {
    this.io.pushed[id] = this.io.now()
    for (const [key, at] of Object.entries(this.io.pushed)) {
      if (this.io.now() - at >= PUSH_WINDOW) delete this.io.pushed[key]
    }
    this.io.save()
    this.wake(id, true, head)
  }

  private wake(id: string, reset = false, expectedHead?: string) {
    const prev = this.polls.get(id)
    const now = this.io.now()
    this.polls.set(id, { since: reset ? now : prev?.since ?? now, next: now,
      snapshot: reset ? null : prev?.snapshot ?? null, expectedHead: reset ? expectedHead : prev?.expectedHead })
    if (prev && reset) this.io.publish({ threadId: id, snapshot: null })
    this.tick()
  }

  tick() {
    const now = this.io.now()
    const eligible = eligibleChecks(this.active, this.io.pushed, now)
    for (const id of this.polls.keys()) if (!eligible.includes(id) && !this.running.has(id)) this.polls.delete(id)
    for (const id of eligible) {
      if (this.running.size >= MAX_CHECK_POLLS) break
      const poll = this.polls.get(id) ?? { since: now, next: now, snapshot: null }
      this.polls.set(id, poll)
      if (this.running.has(id) || poll.next > now) continue
      this.running.add(id)
      const current = () => this.polls.get(id) === poll && eligibleChecks(this.active, this.io.pushed, this.io.now()).includes(id)
      void this.io.read(id).then((snapshot) => {
        if (!current()) return
        const now = this.io.now()
        if (poll.expectedHead && poll.expectedHead !== snapshot.headSha) {
          poll.next = now - poll.since < 2 * MINUTE ? now + 30_000 : Infinity
          return
        }
        poll.expectedHead = undefined
        if (poll.snapshot?.headSha !== snapshot.headSha) poll.since = now
        poll.snapshot = snapshot
        const delay = checkPollDelay(snapshot, poll.since, now)
        poll.next = delay === null ? Infinity : now + delay
        const key = completionKey(snapshot)
        const completed = snapshot.checks.length > 0 && delay === null && !this.io.notified.has(key)
        if (completed) {
          this.io.notified.add(key)
          this.io.save()
        }
        this.io.publish({ threadId: id, snapshot, completed })
      }, (error: unknown) => {
        if (!current()) return
        const now = this.io.now()
        const code = error instanceof GitHubError ? error.code : 'github'
        const delay = poll.snapshot ? checkPollDelay(poll.snapshot, poll.since, now) : null
        poll.next = code === 'changed' ? now + 30_000
          : (code === 'github' || code === 'timeout') && (delay !== null || poll.expectedHead) ? now + (delay ?? 30_000)
            : Infinity
        if (code === 'github' || code === 'timeout') return
        poll.snapshot = null
        this.io.publish({ threadId: id, snapshot: null })
      }).finally(() => { this.running.delete(id) })
    }
  }
}
