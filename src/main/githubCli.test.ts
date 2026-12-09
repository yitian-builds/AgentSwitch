import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { githubCli, withPullRequestBody } from './githubCli'
import { clearGitCommandLog, gitCommandLog } from './gitOps'

vi.mock('./shellEnv', () => ({ getBaseEnv: () => ({ ...process.env }) }))
let temp: string

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'agentswitch-gh-test-'))
  vi.stubEnv('PATH', temp)
  clearGitCommandLog()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})

async function script(code: string) {
  await writeFile(join(temp, 'gh'), '#!/bin/sh\n' + code, { mode: 0o700 })
}

it.each([
  ['not-authenticated', 'To get started with GitHub CLI, please run: gh auth login', 4],
  ['permission', 'HTTP 403: Resource not accessible by integration', 1],
  ['already-exists', 'a pull request for branch already exists', 1],
  ['missing-base', 'GraphQL: Base ref must be a branch', 1],
  ['not-found', 'no pull requests found for branch', 1]
])('classifies %s errors from the CLI', async (code, message, exit) => {
  await script(`printf '%s\\n' '${message}' >&2\nexit ${exit}\n`)
  await expect(githubCli(temp, ['pr', 'view'], 'github.com')).rejects.toMatchObject({ code, host: 'github.com' })
})

it('reports a missing executable', async () => {
  await expect(githubCli(temp, ['pr', 'view'])).rejects.toMatchObject({ code: 'missing-cli' })
})

it('passes arguments literally, logs calls including success, and redacts secrets', async () => {
  await script("printf '%s\\n' \"$1\" 'https://person:password@example.com' 'ghp_secret123'\n")
  const output = await githubCli(temp, ['$(echo injected); literal'])
  expect(output).toBe('$(echo injected); literal\nhttps://***@example.com\n***')
  expect((await gitCommandLog())[0]).toMatchObject({ args: ['gh', '$(echo injected); literal'], ok: true, stdout: expect.stringContaining('https://***@example.com') })
})

it('uses a private temporary body file and deletes it even on failure', async () => {
  let path = ''
  await expect(withPullRequestBody('text\n`code`', async (file) => {
    path = file
    expect(await readFile(file, 'utf8')).toBe('text\n`code`')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    throw new Error('rejected')
  })).rejects.toThrow('rejected')
  expect(path).not.toBe('')
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})
