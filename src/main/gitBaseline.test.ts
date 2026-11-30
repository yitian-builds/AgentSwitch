import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GIT_BASELINE_MAX_BYTES, gitFileBaseline } from './gitOps'

const temps: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function runGit(cwd: string, args: string[]) {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('gitFileBaseline', () => {
  it('returns not-a-repo for a plain directory outside Git', async () => {
    const dir = makeTempDir('agentswitch-nogit-')
    writeFileSync(join(dir, 'hello.txt'), 'hello\n')
    expect(await gitFileBaseline(dir, 'hello.txt')).toEqual({ status: 'not-a-repo', baseline: null })
  })

  it('returns HEAD content for modified files, untracked for new files, and skips binary/large/traversal paths', async () => {
    const dir = makeTempDir('agentswitch-git-baseline-')
    runGit(dir, ['init'])
    writeFileSync(join(dir, 'app.ts'), 'const a = 1\nconst b = 2\n')
    runGit(dir, ['add', 'app.ts'])
    runGit(dir, ['commit', '-m', 'init'])

    // Modify working tree file
    writeFileSync(join(dir, 'app.ts'), 'const a = 1\nconst b = 99\n')
    expect(await gitFileBaseline(dir, 'app.ts')).toEqual({
      status: 'modified',
      baseline: 'const a = 1\nconst b = 2\n'
    })

    // Untracked new file
    writeFileSync(join(dir, 'new.ts'), 'export const x = 1\n')
    expect(await gitFileBaseline(dir, 'new.ts')).toEqual({
      status: 'untracked',
      baseline: ''
    })

    // Known binary extension
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))
    expect(await gitFileBaseline(dir, 'logo.png')).toEqual({
      status: 'binary-or-too-large',
      baseline: null
    })

    // Oversized file (> 500KB)
    writeFileSync(join(dir, 'huge.txt'), 'a'.repeat(GIT_BASELINE_MAX_BYTES + 16))
    expect(await gitFileBaseline(dir, 'huge.txt')).toEqual({
      status: 'binary-or-too-large',
      baseline: null
    })

    // Directory traversal rejected safely
    expect(await gitFileBaseline(dir, '../outside.txt')).toEqual({
      status: 'not-a-repo',
      baseline: null
    })
  })
})
