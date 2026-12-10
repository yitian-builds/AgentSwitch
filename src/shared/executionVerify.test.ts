import { describe, expect, it } from 'vitest'
import { classifyCommand, collectRunActivity, detectClaims, verifyExecution } from './executionVerify'
import type { AgentEvent } from './types'

type Activity = Extract<AgentEvent, { t: 'activity' }>
const run = (cmd: string, exitCode: number | null, id = cmd): Activity => ({
  t: 'activity', id, type: 'run', target: cmd, status: 'done', detail: { input: cmd, exitCode }
})
const evidence = (reply: string, activities: Activity[] = [], outputsCount = 0) =>
  verifyExecution({ stepId: 'step-example', reply, activities, outputsCount })

describe('execution verification', () => {
  it.each([
    ['测试全部通过，编译 0 报错。', ['tests-passed', 'build-passed']],
    ['測試已通過。已修改兩份檔案。', ['tests-passed', 'files-updated']],
    ['テストに成功しました。ファイルを更新しました。', ['tests-passed', 'files-updated']],
    ['All tests passed, build succeeded. Committed the changes.', ['tests-passed', 'build-passed', 'committed']]
  ])('recognizes affirmative statements in %s', (reply, claims) => {
    expect(detectClaims(reply)).toEqual(claims)
  })

  it('ignores negative, future, hypothetical, fenced and quoted statements', () => {
    expect(detectClaims('测试未通过。没有跑测试。尚未提交。\nテストは成功しませんでした。\n' +
      'Tests have not passed. I never committed. If the build succeeded, report it.\n' +
      'I will report when tests pass.\n> Tests passed\n```sh\necho "tests passed"\n```')).toEqual([])
    expect(evidence('Working on it.', [run('npm test', 0)])).toBeNull()
  })

  it('classifies tool commands with flags and rejects output or masked failures as verification', () => {
    expect(classifyCommand('/bin/zsh -lc "npm run test -- --run"')).toBe('test')
    expect(classifyCommand('CI=1 pnpm run build:app')).toBe('build')
    expect(classifyCommand('xcodebuild -scheme Example test')).toBe('test')
    expect(classifyCommand('npx eslint .')).toBe('lint')
    expect(classifyCommand('git commit -m example')).toBe('git')
    expect(classifyCommand('echo "npm test"')).toBe('other')
    expect(classifyCommand('echo "example && npm test"')).toBe('other')
    expect(classifyCommand('npm test || true')).toBe('other')
  })

  it('uses the latest matching exit code and treats unknown exits and a push as insufficient', () => {
    expect(evidence('Tests passed', [run('npm test', 1, 'a'), run('npm test -- --run', 0)])?.status).toBe('verified')
    expect(evidence('Tests passed', [run('npm test', 0, 'a'), run('npm test -- --run', 1)])).toMatchObject({
      status: 'contradicted', mismatchReasons: ['sentinel.reason.failed.tests-passed']
    })
    expect(evidence('Tests passed', [run('npm test', null)])?.status).toBe('unverified')
    expect(evidence('Committed the changes', [run('git push', 0)])?.status).toBe('unverified')
    expect(evidence('Updated the file', [], 1)?.status).toBe('verified')
    expect(evidence('Updated the file', [], 0)?.status).toBe('unverified')
  })

  it('merges running and completion events and bounds the displayed evidence', () => {
    const activities: Parameters<typeof collectRunActivity>[0] = new Map()
    for (let i = 0; i < 10; i++) {
      const activity = run('npm test -- ' + 'x'.repeat(300), 0, 'test-' + i)
      collectRunActivity(activities, { ...activity, status: 'running', detail: { input: activity.detail?.input } })
      collectRunActivity(activities, { ...activity, detail: { exitCode: 0 } })
    }
    const result = evidence('Tests passed', [...activities.values()].map((activity) => ({ ...activity, t: 'activity', target: 'test' })))
    expect(result?.status).toBe('verified')
    expect(result?.evidence.commands).toHaveLength(8)
    expect(result?.evidence.commands.every((command) => command.cmd.length <= 200 && command.exitCode === 0)).toBe(true)
  })
})
