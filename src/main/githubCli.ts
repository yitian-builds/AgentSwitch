import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordGitHubCommand, redactGitSecrets } from './gitOps'
import { limitConcurrency } from './ioLimit'
import { getBaseEnv } from './shellEnv'

export type GitHubErrorCode = 'missing-cli' | 'not-authenticated' | 'permission' | 'already-exists' |
  'missing-base' | 'not-found' | 'timeout' | 'github' | 'busy' | 'invalid-context' | 'unsafe-remote' |
  'default-branch' | 'same-branch' | 'changed' | 'push-rejected' | 'dirty' | 'not-open' | 'no-draft'

export class GitHubError extends Error {
  constructor(readonly code: GitHubErrorCode, message = String(code), readonly host?: string) {
    super(message)
  }
}

export function classifyGitHubError(output: string, exitCode: number | string | null): GitHubErrorCode {
  if (exitCode === 'ENOENT') return 'missing-cli'
  if (exitCode === 4 || /not logged|gh auth login|bad credentials|authentication required|HTTP 401/i.test(output)) return 'not-authenticated'
  if (/already exists|already has (?:an? )?(?:open )?pull request/i.test(output)) return 'already-exists'
  if (/base ref (?:must|was not)|base branch.*(?:not found|does not exist)|could not resolve to a ref/i.test(output)) return 'missing-base'
  if (/HTTP 403|permission|forbidden|not authorized|resource not accessible/i.test(output)) return 'permission'
  if (/HTTP 404|no pull requests? found|could not resolve to a pullrequest|not found/i.test(output)) return 'not-found'
  return 'github'
}

const runLimited = limitConcurrency(2)

export function githubCli(cwd: string, args: string[], host?: string, logCwd = cwd,
  options: { accept?: readonly number[]; logDownload?: boolean } = {}): Promise<string> {
  return runLimited(() => new Promise((resolve, reject) => {
    const started = Date.now()
    let env: NodeJS.ProcessEnv
    try { env = { ...getBaseEnv() } } catch { env = { ...process.env } }
    delete env.GH_REPO
    delete env.GH_HOST
    Object.assign(env, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1', LC_ALL: 'C' })
    const child = execFile('gh', args, { cwd, env, timeout: options.logDownload ? 60_000 : 30_000,
      maxBuffer: (options.logDownload ? 16 : 1) * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const accepted = !error || (typeof error.code === 'number' && !!options.accept?.includes(error.code) && !!stdout.length)
        recordGitHubCommand(logCwd, args, started, error ? typeof error.code === 'number' ? error.code : null : 0, accepted,
          options.logDownload ? Buffer.from('[CI log download]') : stdout, stderr)
        const output = redactGitSecrets(stdout.toString()).trim()
        if (accepted) return resolve(output)
        if (!error) return
        const detail = redactGitSecrets([stderr.toString(), stdout.toString()].filter(Boolean).join('\n')).trim()
        reject(new GitHubError(error.killed ? 'timeout' : classifyGitHubError(detail, error.code ?? null), detail.slice(0, 2000) || undefined, host))
      })
    child.stdin?.end()
  }))
}

export async function withPullRequestBody<T>(body: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'agentswitch-pr-'))
  try {
    const file = join(dir, 'body.md')
    await writeFile(file, body, { mode: 0o600, flag: 'wx' })
    return await run(file)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
