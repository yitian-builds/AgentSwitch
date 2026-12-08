import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseGitHubRemote, parseStoredPullRequest, PullRequests, pushPullRequestBranch } from './pullRequest'
import { createThreadWorktree, threadWorktreeForPullRequest } from './threadWorktree'

vi.mock('./shellEnv', () => ({ getBaseEnv: () => ({ ...process.env }) }))
let temp: string
let repo: string
let bin: string
let bare: string
const threadId = 'test-thread'
const branch = 'topic/sample'
const origin = 'https://github.com/example/project.git'
const head = 'a'.repeat(40)
const data = { number: 12, url: 'https://github.com/example/project/pull/12',
  headRefName: branch, headRefOid: head, headRepository: { name: 'project' }, headRepositoryOwner: { login: 'example' },
  baseRefName: 'main', state: 'OPEN', isDraft: false, isCrossRepository: false }

const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'agentswitch-pr-test-'))
  repo = join(temp, 'repo')
  bin = join(temp, 'bin')
  bare = join(temp, 'bare.git')
  await Promise.all([mkdir(repo), mkdir(bin), mkdir(bare)])
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null')
  for (const who of ['AUTHOR', 'COMMITTER']) {
    vi.stubEnv(`GIT_${who}_NAME`, 'PR fixture')
    vi.stubEnv(`GIT_${who}_EMAIL`, 'fixture@example.invalid')
  }
  run(repo, 'init', '-b', 'main')
  run(repo, 'commit', '--allow-empty', '-m', 'start')
  run(repo, 'switch', '-c', branch)
  run(repo, 'remote', 'add', 'origin', origin)
  run(bare, 'init', '--bare')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})

async function fakeGh(pr: object | null = data) {
  const view = pr ? `printf '%s\\n' '${JSON.stringify(pr)}'` : "echo 'no pull requests found' >&2; exit 1"
  await writeFile(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  'api --hostname') printf '%s\\n' '{"login":"test-user"}';;
  'repo view') printf '%s\\n' '{"defaultBranchRef":{"name":"main"}}';;
  'pr view') ${view};;
  *) echo 'Unexpected command' >&2; exit 42;;
esac
`, { mode: 0o700 })
}

const thread = () => ({ id: threadId, projectDir: repo, title: 'Test title' })

describe('remote and stored PR validation', () => {
  it.each([
    'https://github.com/example/project.git', 'https://github.com/example/project',
    'git@github.com:example/project.git', 'ssh://git@github.com/example/project.git'
  ])('parses %s', (remote) => expect(parseGitHubRemote(remote)).toEqual({ host: 'github.com', owner: 'example', repo: 'project' }))

  it('supports GitHub Enterprise', () => {
    expect(parseGitHubRemote('ssh://git@git.company.test:2222/team/project.git')).toEqual({ host: 'git.company.test', owner: 'team', repo: 'project' })
  })

  it.each(['file:///tmp/owner/repo', '/tmp/example/repo', 'git@github.com:example/../repo', 'http://github.com/example/project', 'https://github.com/example/repo?token=x', 'https://github.com/example/%2Frepo'])('rejects %s', (remote) => {
    expect(parseGitHubRemote(remote)).toBeNull()
  })

  it('rejects mismatched URLs and unsafe branches when restoring thread metadata', () => {
    const fields = { host: 'github.com', owner: 'example', repo: 'project', number: 12, url: data.url, headBranch: branch, baseBranch: 'main', state: 'open', isDraft: false }
    expect(parseStoredPullRequest(fields)).toEqual(fields)
    expect(parseStoredPullRequest({ ...fields, url: 'https://different.test/example/project/pull/12' })).toBeUndefined()
    expect(parseStoredPullRequest({ ...fields, headBranch: '--force' })).toBeUndefined()
    expect(parseStoredPullRequest({ ...fields, number: Infinity })).toBeUndefined()
  })
})

describe('PR confirmation and push', () => {
  it('reads a live PR and only links a regular checkout on explicit action', async () => {
    await fakeGh()
    const pr = new PullRequests(join(temp, 'worktrees'), () => false)
    const preview = await pr.preview(thread())
    expect(preview).toMatchObject({ account: 'test-user', remoteUrl: origin, branch, base: 'main', linked: false, pullRequest: { number: 12 } })
    await expect(pr.action(thread(), preview.token, { kind: 'associate' })).resolves.toMatchObject({ associated: true, pullRequest: { number: 12 } })
    await expect(pr.action(thread(), preview.token, { kind: 'push' })).rejects.toMatchObject({ code: 'not-found' })
  })

  it('uses the upstream remote when origin is absent and rejects a rewritten push URL', async () => {
    await fakeGh()
    run(repo, 'remote', 'rename', 'origin', 'upstream')
    run(repo, 'config', `branch.${branch}.remote`, 'upstream')
    const pr = new PullRequests(join(temp, 'worktrees'), () => false)
    expect((await pr.preview(thread())).remoteUrl).toBe(origin)
    run(repo, 'config', 'url.https://other.test/example/project.git.pushInsteadOf', origin)
    await expect(pr.preview(thread())).rejects.toMatchObject({ code: 'unsafe-remote' })
  })

  it('rejects a changed remote host before pushing, including a separately configured push URL', async () => {
    await fakeGh()
    const pr = new PullRequests(join(temp, 'worktrees'), () => false)
    const preview = await pr.preview(thread())
    const linked = { ...thread(), pullRequest: preview.pullRequest! }
    run(repo, 'remote', 'set-url', 'origin', 'https://git.company.test/example/project.git')
    await expect(pr.action(linked, preview.token, { kind: 'push' })).rejects.toMatchObject({ code: 'changed' })
    run(repo, 'remote', 'set-url', 'origin', origin)
    run(repo, 'remote', 'set-url', '--push', 'origin', 'https://git.company.test/example/project.git')
    await expect(pr.action(linked, preview.token, { kind: 'push' })).rejects.toMatchObject({ code: 'unsafe-remote' })
  })

  it('rejects a changed PR number and PRs originating from forks', async () => {
    await fakeGh()
    const pr = new PullRequests(join(temp, 'worktrees'), () => false)
    const preview = await pr.preview(thread())
    await fakeGh({ ...data, number: 13, url: data.url.replace('/12', '/13') })
    await expect(pr.action({ ...thread(), pullRequest: preview.pullRequest! }, preview.token, { kind: 'push' })).rejects.toMatchObject({ code: 'changed' })
    await fakeGh({ ...data, isCrossRepository: true })
    await expect(pr.preview(thread())).rejects.toMatchObject({ code: 'changed' })
  })

  it('disables creation from the default branch and rejects writes while busy', async () => {
    await fakeGh(null)
    run(repo, 'switch', 'main')
    let busy = false
    const pr = new PullRequests(join(temp, 'worktrees'), () => busy)
    const preview = await pr.preview(thread())
    expect(preview.canCreate).toBe(false)
    const action = { kind: 'create', title: 'title', base: 'main', body: '', draft: false } as const
    await expect(pr.action(thread(), preview.token, action)).rejects.toMatchObject({ code: 'default-branch' })
    busy = true
    await expect(pr.action(thread(), preview.token, action)).rejects.toMatchObject({ code: 'busy' })
  })

  it('commits worktree changes without reading its .git file and pushes only that branch without force', async () => {
    const root = join(temp, 'worktrees')
    const wt = await createThreadWorktree({ root, threadId, projectDir: repo, title: 'PR test', baseRef: 'main' })
    await writeFile(join(wt.path, 'change.txt'), 'local change')
    await writeFile(join(wt.path, '.git'), 'invalid worktree pointer\n')
    const safe = await threadWorktreeForPullRequest(root, threadId, repo)
    expect(await safe.commit('PR title')).toBe(true)
    run(repo, 'remote', 'set-url', 'origin', bare)
    await pushPullRequestBranch(safe.repo, 'origin', safe.branch)
    expect(run(bare, 'log', '-1', '--format=%s', `refs/heads/${safe.branch}`)).toBe('PR title')
    expect(run(bare, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${safe.branch}`)
    expect(run(repo, 'config', `branch.${safe.branch}.remote`)).toBe('origin')
    run(repo, 'push', 'origin', `refs/heads/${safe.branch}:refs/heads/${branch}`)
    await expect(pushPullRequestBranch(repo, 'origin', branch)).rejects.toMatchObject({ code: 'push-rejected' })
    expect(run(bare, 'rev-parse', `refs/heads/${branch}`)).toBe(run(bare, 'rev-parse', `refs/heads/${safe.branch}`))
  })

  it('creates a draft PR after committing and pushing a worktree, passing the body via file', async () => {
    const root = join(temp, 'worktrees')
    const wt = await createThreadWorktree({ root, threadId, projectDir: repo, title: 'PR test', baseRef: 'main' })
    await writeFile(join(wt.path, 'change.txt'), 'local change')
    run(repo, 'remote', 'add', 'local-test', bare)
    const created = join(temp, 'created')
    const captured = join(temp, 'body')
    const fields = { ...data, headRefName: wt.branch, isDraft: true }
    vi.stubEnv('PR_CREATED_FILE', created)
    vi.stubEnv('PR_BODY_CAPTURE', captured)
    await writeFile(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  'api --hostname') printf '%s\\n' '{"login":"test-user"}';;
  'repo view') printf '%s\\n' '{"defaultBranchRef":{"name":"main"}}';;
  'pr view')
    [ -f "$PR_CREATED_FILE" ] || { echo 'no pull requests found' >&2; exit 1; }
    printf '%s\\n' '${JSON.stringify(fields)}';;
  'pr create')
    seen_draft=no
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --body-file) shift; /bin/cp "$1" "$PR_BODY_CAPTURE" || exit 41;;
        --draft) seen_draft=yes;;
      esac
      shift
    done
    [ "$seen_draft" = yes ] || exit 42
    printf '%s\\n' '${data.url}' > "$PR_CREATED_FILE";;
  *) exit 43;;
esac
`, { mode: 0o700 })
    const push = vi.fn((cwd: string, _remote: string, head: string) => pushPullRequestBranch(cwd, 'local-test', head))
    const prs = new PullRequests(root, () => false, push)
    const chat = { ...thread(), worktree: wt }
    const preview = await prs.preview(chat)
    expect(preview).toMatchObject({ worktree: true, dirty: true, canCreate: true, pullRequest: null })
    await expect(prs.action(chat, preview.token, { kind: 'create', title: 'Test PR', base: 'main', body: 'Description\nwith newlines', draft: true }))
      .resolves.toMatchObject({ pullRequest: { number: 12, isDraft: true }, created: true })
    expect(push).toHaveBeenCalledWith(expect.any(String), 'origin', wt.branch)
    expect(run(bare, 'log', '-1', '--format=%s', wt.branch)).toBe('Test PR')
    expect(await readFile(captured, 'utf8')).toBe('Description\nwith newlines')
  })

  it('rechecks merged cleanup and preserves the branch if local changes appear', async () => {
    const root = join(temp, 'worktrees')
    const wt = await createThreadWorktree({ root, threadId, projectDir: repo, title: 'Merged', baseRef: 'main' })
    await fakeGh({ ...data, headRefName: wt.branch, headRefOid: wt.baseCommit, state: 'MERGED' })
    const prs = new PullRequests(root, () => false)
    const chat = { ...thread(), worktree: wt }
    const preview = await prs.preview(chat)
    expect(preview.canDeleteBranch).toBe(true)
    const linked = { ...chat, pullRequest: preview.pullRequest! }
    await writeFile(join(wt.path, 'unpublished.txt'), 'preserve')
    await expect(prs.action(linked, preview.token, { kind: 'cleanup', deleteBranch: true })).rejects.toMatchObject({ code: 'changed' })
    const refreshed = await prs.preview(linked)
    expect(refreshed.canDeleteBranch).toBe(false)
    await expect(prs.action(linked, refreshed.token, { kind: 'cleanup', deleteBranch: false })).resolves.toMatchObject({ cleaned: true })
    expect(run(repo, 'show', `${wt.branch}:unpublished.txt`)).toBe('preserve')
  })
})
