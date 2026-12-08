import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ThreadWorktree } from '@shared/chat'
import type { PullRequest, PullRequestAction, PullRequestActionValue, PullRequestPreview } from '@shared/types'
import { GitHubError, githubCli, withPullRequestBody } from './githubCli'
import { git, gitWorktree, isInside, redactGitSecrets } from './gitOps'
import { discardThreadWorktree, readThreadWorktree, threadWorktreeForPullRequest } from './threadWorktree'

type Repository = Pick<PullRequest, 'host' | 'owner' | 'repo'>
type Remote = Repository & { name: string; url: string }
type LivePullRequest = PullRequest & { headOid: string }
type RunGit = (args: string[]) => Promise<string>

const branchPattern = /^(?![-/])(?!.*(?:\.\.|@\{|\/\/|\/$|\.$|(?:^|\/)\.|\.lock(?:\/|$)))[^\s\x00-\x20\x7f~^:?*\[\\]{1,240}$/u
const validBranch = (value: unknown): value is string => typeof value === 'string' && value !== '@' && branchPattern.test(value)
const validPart = (value: unknown): value is string => typeof value === 'string' && /^[a-z\d_.-]{1,100}$/i.test(value) && value !== '.' && value !== '..'
const validHost = (value: unknown): value is string => typeof value === 'string' && value.length < 254 &&
  /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/i.test(value)

export function parseGitHubRemote(raw: string): Repository | null {
  if (/[\x00-\x20\x7f\\%?#]/.test(raw)) return null
  const scp = /^git@([^:/]+):([^/]+)\/([^/]+)$/.exec(raw)
  const uri = /^(?:https:\/\/(?:[^/@]+@)?|ssh:\/\/git@)([^/:]+)(?::(\d{1,5}))?\/([^/]+)\/([^/]+)\/?$/.exec(raw)
  if (uri?.[2] && (Number(uri[2]) > 65535 || Number(uri[2]) < 1 || (raw.startsWith('https:') && uri[2] !== '443'))) return null
  const match = scp ?? (uri && [uri[0], uri[1], uri[3], uri[4]])
  if (!match) return null
  const [, host, owner, path] = match
  const repo = path.replace(/\.git$/i, '')
  return validHost(host) && validPart(owner) && validPart(repo) ? { host: host.toLowerCase(), owner, repo } : null
}

function sameRepo(a: Repository, b: Repository) {
  return a.host === b.host && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
}

function validPullUrl(url: unknown, repo: Repository, number: number): url is string {
  if (typeof url !== 'string' || url.length > 1024) return false
  return url.toLowerCase() === `https://${repo.host}/${repo.owner}/${repo.repo}/pull/${number}`.toLowerCase()
}

export function parseStoredPullRequest(raw: unknown): PullRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { host, owner, repo, number, url, headBranch, baseBranch, state, isDraft } = raw as Partial<PullRequest>
  if (!validHost(host) || !validPart(owner) || !validPart(repo) || typeof number !== 'number' ||
      !Number.isSafeInteger(number) || number <= 0 || !validPullUrl(url, { host, owner, repo }, number) ||
      !validBranch(headBranch) || !validBranch(baseBranch) || headBranch === baseBranch ||
      (state !== 'open' && state !== 'merged' && state !== 'closed') || typeof isDraft !== 'boolean') return undefined
  return { host: host.toLowerCase(), owner, repo, number, url, headBranch, baseBranch, state, isDraft }
}

type Context = { repo: string; cwd: string; path: string; branch: string; baseRef?: string; run: RunGit; commit?: (title: string) => Promise<boolean>; remote: Remote }
export type PullRequestThread = { id: string; projectDir: string; title: string; worktree?: ThreadWorktree; pullRequest?: PullRequest }

const localConfig = (repo: string, key: string) =>
  git(repo, ['config', '--local', '--no-includes', '--null', '--get-all', key]).then((out) => out.split('\0').filter(Boolean), () => [])

async function findRemote(repo: string, branch: string): Promise<Remote> {
  const origin = await localConfig(repo, 'remote.origin.url')
  const [upstream] = origin.length ? ['origin'] : await localConfig(repo, `branch.${branch}.remote`)
  if (!upstream || !/^[\w][\w./-]{0,119}$/.test(upstream)) throw new GitHubError('unsafe-remote')
  const urls = origin.length ? origin : await localConfig(repo, `remote.${upstream}.url`)
  const repository = urls.length === 1 ? parseGitHubRemote(urls[0]) : null
  const pushUrls = await localConfig(repo, `remote.${upstream}.pushurl`)
  if (!repository || pushUrls.length > 1) throw new GitHubError('unsafe-remote')
  const url = pushUrls[0] ?? urls[0]
  const pushRepo = parseGitHubRemote(url)
  if (!pushRepo || !sameRepo(repository, pushRepo)) throw new GitHubError('unsafe-remote')
  // Reject effective URLs rewritten by includes, pushInsteadOf, or another config layer.
  const effective = await git(repo, ['remote', 'get-url', '--push', '--all', upstream])
  if (effective.trim() !== url) throw new GitHubError('unsafe-remote')
  return { ...repository, name: upstream, url }
}

async function resolveContext(root: string, thread: PullRequestThread): Promise<Context> {
  const registered = readThreadWorktree(root, thread.id, thread.projectDir)
  if (registered || thread.worktree?.state === 'active') {
    const worktree = await threadWorktreeForPullRequest(root, thread.id, thread.projectDir)
    if (!validBranch(worktree.branch)) throw new GitHubError('invalid-context')
    return { ...worktree, remote: await findRemote(worktree.repo, worktree.branch) }
  }
  const worktree = await gitWorktree(thread.projectDir)
  if (!worktree) throw new GitHubError('invalid-context')
  const repo = worktree.root
  const run: RunGit = (args) => git(repo, ['-c', 'core.fsmonitor=false', ...args])
  const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']).then((raw) => raw.trim(), () => '')
  if (!validBranch(branch)) throw new GitHubError('invalid-context')
  return { repo, cwd: worktree.dir, path: repo, branch, run, remote: await findRemote(repo, branch) }
}

const repoArg = (remote: Remote) => `${remote.host}/${remote.owner}/${remote.repo}`

/** Resolve the linked PR from trusted chat state and the repository on every read. */
export async function resolveLinkedPullRequest(root: string, thread: PullRequestThread) {
  if (!thread.pullRequest) throw new GitHubError('not-found')
  const ctx = await resolveContext(root, thread)
  verifyLinked(thread, ctx)
  const pr = await view(ctx)
  verifyLinked(thread, ctx, pr)
  if (!pr) throw new GitHubError('not-found')
  return {
    pr,
    selector: repoArg(ctx.remote),
    run: (args: string[], options?: Parameters<typeof githubCli>[4]) =>
      githubCli(ctx.repo, [...args, '--repo', repoArg(ctx.remote)], ctx.remote.host, ctx.path, options),
    /** `gh api graphql` on the PR's host; fields go in as -f/-F arguments, never into the query text. */
    graphql: (query: string, fields: Record<string, string | number>) =>
      githubCli(ctx.repo, ['api', 'graphql', '--hostname', ctx.remote.host, '-f', `query=${query}`,
        ...Object.entries(fields).flatMap(([key, value]) => [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`])],
      ctx.remote.host, ctx.path)
  }
}
const gh = (ctx: Context, args: string[]) => githubCli(ctx.repo, args, ctx.remote.host, ctx.path)
const api = (ctx: Context, path: string) => gh(ctx, ['api', '--hostname', ctx.remote.host, path])

async function view(ctx: Context): Promise<LivePullRequest | null> {
  const raw = await gh(ctx, ['pr', 'view', '--repo', repoArg(ctx.remote), '--json',
    'number,url,headRefName,headRefOid,headRepository,headRepositoryOwner,baseRefName,state,isDraft,isCrossRepository', '--', ctx.branch])
    .catch((error: unknown) => {
      if (error instanceof GitHubError && error.code === 'not-found') return null
      throw error
    })
  if (raw === null) return null
  const data = JSON.parse(raw)
  const pr = parseStoredPullRequest({
    ...ctx.remote, number: data.number, url: data.url, headBranch: data.headRefName, baseBranch: data.baseRefName,
    state: typeof data.state === 'string' ? data.state.toLowerCase() : null, isDraft: data.isDraft
  })
  if (!pr || pr.headBranch !== ctx.branch ||
      data.isCrossRepository !== false || data.headRepository?.name?.toLowerCase() !== ctx.remote.repo.toLowerCase() ||
      data.headRepositoryOwner?.login?.toLowerCase() !== ctx.remote.owner.toLowerCase() ||
      !/^[a-f0-9]{40,64}$/i.test(data.headRefOid)) throw new GitHubError('changed')
  return { ...pr, headOid: data.headRefOid }
}

function verifyLinked(thread: PullRequestThread, ctx: Context, pr?: PullRequest | null) {
  const linked = thread.pullRequest
  if (!linked) return
  if (!sameRepo(linked, ctx.remote) || linked.headBranch !== ctx.branch ||
      (pr !== undefined && (!pr || linked.number !== pr.number))) throw new GitHubError('changed')
}

const status = (ctx: Context) => ctx.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
async function cleanUpCanDelete(ctx: Context, pr: LivePullRequest) {
  if (pr.state !== 'merged' || !ctx.commit || await status(ctx)) return false
  // GitHub's live PR head includes all published commits even when merged by squash/rebase.
  return ctx.run(['merge-base', '--is-ancestor', 'HEAD', pr.headOid]).then(() => true, () => false)
}

/** Bound reads, with no symlink traversal for repository templates and Agent draft files. */
async function safeText(root: string, name: string): Promise<string> {
  const file = join(root, name)
  const hostRoot = await realpath(root)
  const actual = await realpath(file).catch(() => '')
  if (!actual || !isInside(hostRoot, actual) || actual !== join(hostRoot, name)) return ''
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
  if (!handle) return ''
  try {
    const meta = await handle.stat()
    if (!meta.isFile() || meta.size > 48_000) return ''
    const buffer = Buffer.alloc(meta.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

export async function pushPullRequestBranch(repo: string, remote: string, branch: string) {
  if (!validBranch(branch) || !/^[\w][\w./-]{0,119}$/.test(remote)) throw new GitHubError('invalid-context')
  const ref = `refs/heads/${branch}`
  try {
    await git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', `remote.${remote}.mirror=false`,
      '-c', 'http.followRedirects=false', 'push', '--porcelain', '-u', '--no-follow-tags', '--recurse-submodules=no',
      '--', remote, `${ref}:${ref}`], true)
  } catch (error) {
    const message = redactGitSecrets(error instanceof Error ? error.message : String(error))
    throw new GitHubError('push-rejected', message)
  }
}

interface Confirmation {
  threadId: string
  ctx: Context
  defaultBranch: string
  number: number | null
  at: number
  draftBefore?: string
}

export class PullRequests {
  private confirmations = new Map<string, Confirmation>()
  private working = new Set<string>()
  constructor(private readonly root: string, private readonly isBusy: (id: string) => boolean,
    private readonly pushBranch = pushPullRequestBranch) {}
  busy(id: string) { return this.working.has(id) }

  async loginHost(thread: PullRequestThread) {
    const ctx = await resolveContext(this.root, thread)
    verifyLinked(thread, ctx)
    return ctx.remote.host
  }

  async preview(thread: PullRequestThread): Promise<PullRequestPreview> {
    const ctx = await resolveContext(this.root, thread)
    verifyLinked(thread, ctx)
    const [account, repo, pr, dirty] = await Promise.all([
      api(ctx, 'user').then((raw) => JSON.parse(raw).login),
      gh(ctx, ['repo', 'view', repoArg(ctx.remote), '--json', 'defaultBranchRef']).then((raw) => JSON.parse(raw)),
      view(ctx),
      status(ctx)
    ])
    const defaultBranch = repo.defaultBranchRef?.name
    if (!validBranch(defaultBranch) || !validPart(account)) throw new GitHubError('invalid-context')
    verifyLinked(thread, ctx, pr)
    const base = pr?.baseBranch ?? (validBranch(ctx.baseRef) && ctx.baseRef !== 'HEAD' ? ctx.baseRef : defaultBranch)
    const baseRef = `refs/remotes/${ctx.remote.name}/${base}`
    const compareRef = await ctx.run(['show-ref', '--verify', '--quiet', baseRef]).then(() => baseRef, () => `refs/heads/${base}`)
    const commits = (await ctx.run(['log', '-20', '--format=%h %s', `${compareRef}..HEAD`, '--']).catch(() => '')).trim().split('\n').filter(Boolean)
    const template = await safeText(ctx.path, '.github/pull_request_template.md')
    const canDeleteBranch = pr ? await cleanUpCanDelete(ctx, pr) : false
    const token = randomUUID()
    this.confirmations.set(token, { threadId: thread.id, ctx, defaultBranch, number: pr?.number ?? null, at: Date.now() })
    if (this.confirmations.size > 128) this.confirmations.delete(this.confirmations.keys().next().value!)
    return {
      token, account, remoteUrl: redactGitSecrets(ctx.remote.url), branch: ctx.branch, base,
      title: thread.title.slice(0, 256), body: [template.trim(), commits.length ? commits.map((commit) => `- ${commit}`).join('\n') : ''].filter(Boolean).join('\n\n'),
      commits, pullRequest: pr, linked: !!thread.pullRequest, dirty: !!dirty,
      canCreate: ctx.branch !== defaultBranch, canDeleteBranch, worktree: !!ctx.commit
    }
  }

  async action(thread: PullRequestThread, token: string, action: PullRequestAction): Promise<PullRequestActionValue> {
    const confirmed = this.confirmations.get(token)
    if (!confirmed || confirmed.threadId !== thread.id || Date.now() - confirmed.at > 30 * 60_000) throw new GitHubError('changed')
    if (this.busy(thread.id) || this.isBusy(thread.id)) throw new GitHubError('busy')
    this.working.add(thread.id)
    try {
      const ctx = await resolveContext(this.root, thread)
      this.verifyContext(confirmed, ctx)
      verifyLinked(thread, ctx)
      if (action.kind === 'draft-start' || action.kind === 'draft-read') return { draft: await this.draft(ctx, confirmed, action.kind) }
      const pr = await view(ctx)
      verifyLinked(thread, ctx, pr)
      if (action.kind !== 'create' && (pr?.number ?? null) !== confirmed.number) throw new GitHubError('changed')
      if (action.kind === 'create') {
        if (ctx.branch === confirmed.defaultBranch) throw new GitHubError('default-branch')
        if (pr && pr.state === 'open') {
          if (!ctx.commit) throw new GitHubError('already-exists')
          return { pullRequest: pr, associated: true }
        }
        return this.create(thread, confirmed, ctx, action)
      }
      if (!pr) throw new GitHubError('not-found')
      if (action.kind === 'associate') return { pullRequest: pr, associated: true }
      if (action.kind === 'open') return { url: pr.url }
      if (!thread.pullRequest) throw new GitHubError('not-found')
      if (action.kind === 'cleanup') {
        if (pr.state !== 'merged' || !ctx.commit) throw new GitHubError('changed')
        const current = await resolveContext(this.root, thread)
        this.verifyContext(confirmed, current)
        const canDelete = await cleanUpCanDelete(current, pr)
        // A preview that offered to keep the branch must never become a deletion.
        if (action.deleteBranch && !canDelete) throw new GitHubError('changed')
        const deleteBranch = action.deleteBranch
        if (!deleteBranch && await status(current)) await current.commit?.('AgentSwitch: save chat changes')
        await discardThreadWorktree(this.root, thread.id, thread.projectDir, { deleteBranch })
        return { cleaned: true }
      }
      if (pr.state !== 'open') throw new GitHubError('not-open')
      if (ctx.branch === pr.baseBranch || ctx.branch === confirmed.defaultBranch) throw new GitHubError('same-branch')
      const pushedHead = await this.commitAndPush(thread, confirmed, ctx, `Update PR #${pr.number}`)
      return { pullRequest: pr, pushedHead }
    } finally {
      this.working.delete(thread.id)
    }
  }

  private verifyContext(confirmed: Confirmation, ctx: Context) {
    if (confirmed.ctx.repo !== ctx.repo || confirmed.ctx.path !== ctx.path || confirmed.ctx.branch !== ctx.branch ||
        confirmed.ctx.remote.name !== ctx.remote.name || confirmed.ctx.remote.url !== ctx.remote.url ||
        !sameRepo(confirmed.ctx.remote, ctx.remote)) throw new GitHubError('changed')
  }

  private async commitAndPush(thread: PullRequestThread, confirmed: Confirmation, ctx: Context, title: string) {
    const inProgress = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    for (const name of inProgress) {
      const path = (await ctx.run(['rev-parse', '--path-format=absolute', '--git-path', name])).trim()
      if (await stat(path).then(() => true, () => false)) throw new GitHubError('busy')
    }
    const ready = await resolveContext(this.root, thread)
    this.verifyContext(confirmed, ready)
    if (this.isBusy(thread.id)) throw new GitHubError('busy')
    if (ready.commit) await ready.commit(title)
    else if (await status(ready)) throw new GitHubError('dirty')
    const current = await resolveContext(this.root, thread)
    this.verifyContext(confirmed, current)
    if (this.isBusy(thread.id)) throw new GitHubError('busy')
    const head = (await current.run(['rev-parse', '--verify', 'HEAD'])).trim()
    await this.pushBranch(current.repo, current.remote.name, current.branch)
    return head
  }

  private async create(thread: PullRequestThread, confirmed: Confirmation, ctx: Context, action: Extract<PullRequestAction, { kind: 'create' }>) {
    const title = action.title.trim()
    const base = action.base.trim()
    if (!title || title.length > 256 || /[\x00-\x1f\x7f]/.test(title) || action.body.length > 60_000 || !validBranch(base)) throw new GitHubError('invalid-context')
    if (base === ctx.branch) throw new GitHubError('same-branch')
    const path = `repos/${ctx.remote.owner}/${ctx.remote.repo}/git/ref/heads/${base.split('/').map(encodeURIComponent).join('/')}`
    await api(ctx, path).catch((error: unknown) => {
      if (error instanceof GitHubError && error.code === 'not-found') throw new GitHubError('missing-base')
      throw error
    })
    const pushedHead = await this.commitAndPush(thread, confirmed, ctx, title)
    try {
      await withPullRequestBody(action.body, (file) => gh(ctx, ['pr', 'create', '--repo', repoArg(ctx.remote),
        '--base', base, '--head', ctx.branch, '--title', title, '--body-file', file, ...(action.draft ? ['--draft'] : [])]))
    } catch (error) {
      if (!(error instanceof GitHubError && error.code === 'already-exists' && ctx.commit)) throw error
      const existing = await view(ctx)
      if (existing?.state !== 'open') throw error
      return { pullRequest: existing, associated: true, pushedHead }
    }
    const pr = await view(ctx)
    if (!pr || pr.baseBranch !== base || pr.state !== 'open') throw new GitHubError('changed')
    return { pullRequest: pr, created: true, pushedHead }
  }

  private async draft(ctx: Context, confirmed: Confirmation, kind: 'draft-start' | 'draft-read') {
    const dir = join(ctx.cwd, '.agentswitch')
    const file = join(dir, 'pr-body.md')
    if (kind === 'draft-start') {
      const path = await realpath(dir).catch(() => null)
      if (path && (!isInside(await realpath(ctx.path), path) || path !== join(await realpath(ctx.cwd), '.agentswitch'))) throw new GitHubError('invalid-context')
      const existing = await lstat(file).catch(() => null)
      if (existing && !existing.isFile()) throw new GitHubError('invalid-context')
      confirmed.draftBefore = existing ? `${existing.ino}:${existing.mtimeMs}:${existing.size}` : ''
      return ''
    }
    const written = await lstat(file).catch(() => null)
    if (confirmed.draftBefore === undefined || !written ||
        confirmed.draftBefore === `${written.ino}:${written.mtimeMs}:${written.size}`) throw new GitHubError('no-draft')
    const draft = await safeText(ctx.cwd, '.agentswitch/pr-body.md')
    if (!draft.trim()) throw new GitHubError('no-draft')
    confirmed.draftBefore = undefined
    return draft
  }
}
