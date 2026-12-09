import type { PullRequest } from '@shared/types'

// Pure PR parsing/validation. Kept free of git/electron imports so chatStore (also loaded in worker threads) stays light.

export type Repository = Pick<PullRequest, 'host' | 'owner' | 'repo'>

const branchPattern = /^(?![-/])(?!.*(?:\.\.|@\{|\/\/|\/$|\.$|(?:^|\/)\.|\.lock(?:\/|$)))[^\s\x00-\x20\x7f~^:?*\[\\]{1,240}$/u
export const validBranch = (value: unknown): value is string => typeof value === 'string' && value !== '@' && branchPattern.test(value)
export const validPart = (value: unknown): value is string => typeof value === 'string' && /^[a-z\d_.-]{1,100}$/i.test(value) && value !== '.' && value !== '..'
export const validHost = (value: unknown): value is string => typeof value === 'string' && value.length < 254 &&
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

export function sameRepo(a: Repository, b: Repository) {
  return a.host === b.host && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
}

export function validPullUrl(url: unknown, repo: Repository, number: number): url is string {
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
