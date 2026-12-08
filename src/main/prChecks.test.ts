import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { PullRequest, PullRequestChecks } from '@shared/types'
import { actionsRunId, checkPollDelay, eligibleChecks, parseChecks, PrChecksPoller, PUSH_WINDOW, readPullRequestChecks } from './prChecks'

vi.mock('./shellEnv', () => ({ getBaseEnv: () => ({ ...process.env }) }))

const pr: PullRequest = {
  number: 12, url: 'https://github.com/example/project/pull/12', host: 'github.com', owner: 'example', repo: 'project',
  headBranch: 'feature', baseBranch: 'main', state: 'open', isDraft: false
}
const sha = 'a'.repeat(40)
const newSha = 'b'.repeat(40)
const goodLink = 'https://github.com/example/project/actions/runs/123/job/456'
const pending: PullRequestChecks = { number: 12, url: pr.url, headSha: sha,
  checks: [{ name: 'Test', workflow: 'CI', bucket: 'pending', link: goodLink, startedAt: '', completedAt: '', actions: true }] }
const complete: PullRequestChecks = { ...pending, checks: [{ ...pending.checks[0], bucket: 'fail' }] }

describe('CI reads and scheduling', () => {
  it('polls at 30 seconds, slows after 30 minutes, and stops when finished', () => {
    expect(checkPollDelay(pending, 0, 29 * 60_000)).toBe(30_000)
    expect(checkPollDelay(pending, 0, 30 * 60_000)).toBe(120_000)
    expect(checkPollDelay(complete, 0, 0)).toBeNull()
    expect(checkPollDelay({ ...pending, checks: [] }, 0, 0)).toBe(30_000)
    expect(checkPollDelay({ ...pending, checks: [] }, 0, 120_000)).toBeNull()
  })

  it('prioritizes the open chat and only keeps four recently pushed chats alongside it', () => {
    const now = PUSH_WINDOW + 100
    expect(eligibleChecks('active', { expired: 100, a: now - 1, b: now - 2, c: now - 3, d: now - 4, e: now - 5 }, now))
      .toEqual(['active', 'a', 'b', 'c', 'd'])
  })

  it('caps concurrent reads to five', async () => {
    const read = vi.fn(() => new Promise<PullRequestChecks>(() => {}))
    const poller = new PrChecksPoller({ now: () => 100, read, pushed: { a: 99, b: 99, c: 99, d: 99, e: 99, f: 99 },
      publish: vi.fn(), notified: new Set(), save: vi.fn() })
    poller.watch('active')
    poller.watch('another')
    poller.tick()
    expect(read).toHaveBeenCalledTimes(5)
  })

  it('restarts after pushing, rejects the previous head and notifies once per completed head across instances', async () => {
    let now = 100
    const read = vi.fn().mockResolvedValue(pending)
    const publish = vi.fn()
    const io = { now: () => now, read, publish, pushed: {}, notified: new Set<string>(), save: vi.fn() }
    const poller = new PrChecksPoller(io)
    poller.watch('chat')
    await settle()
    read.mockResolvedValue(complete)
    now += 30_000
    poller.tick()
    await settle()
    expect(publish.mock.lastCall?.[0]).toMatchObject({ completed: true, snapshot: { headSha: sha } })
    now += 30_000
    poller.tick()
    expect(read).toHaveBeenCalledTimes(2)
    poller.push('chat', newSha)
    await settle()
    expect(publish.mock.lastCall?.[0]).toMatchObject({ snapshot: null })
    now += 30_000
    read.mockResolvedValue({ ...complete, headSha: newSha })
    poller.tick()
    await settle()
    expect(publish.mock.lastCall?.[0]).toMatchObject({ completed: true, snapshot: { headSha: newSha } })
    new PrChecksPoller({ ...io, notified: new Set([...io.notified]) }).watch('chat')
    await settle()
    expect(publish.mock.lastCall?.[0]).toMatchObject({ completed: false, snapshot: { headSha: newSha } })
  })

  it('validates Actions link host, repo, and numeric run ID', () => {
    expect(actionsRunId(goodLink, pr)).toBe('123')
    for (const link of [
      'https://another.example/example/project/actions/runs/123', 'https://github.com/other/project/actions/runs/123',
      'https://github.com/example/project/actions/runs/not-a-run', 'javascript:alert(1)'
    ]) expect(actionsRunId(link, pr)).toBeNull()
    expect(parseChecks(JSON.stringify([{ name: 'External', bucket: 'fail', link: 'https://ci.example/status' }]), pr)[0].actions).toBe(false)
  })

  it('accepts nonzero gh checks exit codes carrying JSON and rejects results if the PR head changes', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'agentswitch-checks-'))
    try {
      const repo = join(tmp, 'repo')
      await mkdir(repo)
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
      git('init', '-b', 'feature')
      git('remote', 'add', 'origin', 'https://github.com/example/project.git')
      vi.stubEnv('PATH', `${tmp}:${process.env.PATH}`)
      vi.stubEnv('CI_VIEW_MARK', join(tmp, 'read-checks'))
      const view = { number: pr.number, url: pr.url, headRefName: pr.headBranch, baseRefName: pr.baseBranch, state: 'OPEN',
        isDraft: false, isCrossRepository: false, headRepository: { name: pr.repo }, headRepositoryOwner: { login: pr.owner }, headRefOid: sha }
      await writeFile(join(tmp, 'gh'), `#!/bin/sh
case "$1 $2" in
 'pr view')
   if [ "$SHIFT_HEAD" = yes ] && [ -f "$CI_VIEW_MARK" ]; then
     echo '${JSON.stringify({ ...view, headRefOid: newSha })}'
   else
     echo '${JSON.stringify(view)}'
   fi;;
 'pr checks')
   : > "$CI_VIEW_MARK"
   echo '${JSON.stringify(complete.checks)}'
   exit 1;;
 *) exit 1;;
esac
`, { mode: 0o700 })
      const thread = { id: 'chat', title: 'Chat', projectDir: repo, pullRequest: pr }
      expect(await readPullRequestChecks(tmp, thread)).toMatchObject(complete)
      await rm(join(tmp, 'read-checks'))
      vi.stubEnv('SHIFT_HEAD', 'yes')
      await expect(readPullRequestChecks(tmp, thread)).rejects.toMatchObject({ code: 'changed' })
    } finally {
      vi.unstubAllEnvs()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
