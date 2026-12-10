import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectContinuitySnapshot } from '@shared/continuity'

vi.hoisted(() => {
  Object.assign(globalThis, {
    document: { documentElement: { lang: '' } },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: {
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      agentswitch: { i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: () => () => {} } }
    }
  })
})
vi.mock('../state/chat', () => ({ selectThread: vi.fn() }))

import { ProjectContinuityView } from './ProjectContinuity'

const project = '/synthetic/project'
const snapshot: ProjectContinuitySnapshot = {
  projectDir: project,
  generatedAt: 1,
  workspaceTruth: {
    isGitRepo: true, branch: 'feature/login', dirtyFilesCount: 2, staleWorktreeCount: 1,
    recentCommits: [{ sha: 'abc1234', subject: 'Add login form', authoredAt: 1 }],
    dirtySample: [{ path: 'src/login.ts', status: 'M' }],
    activeOrOrphanProcesses: [{ pid: 51, pgid: 51, threadId: 'a', cwd: project, command: 'vite', startedAt: 1, isExternalVolume: false, status: 'orphan' }]
  },
  agentTruth: {
    activeThreads: [{ threadId: 'a', title: '登录页改造', updatedAt: 5, status: 'error', taskSummary: '表单完成，接口联调中',
      latestVerification: { status: 'unverified', mismatchReasons: [] }, outputFilesCount: 3, missingVaultTurns: 0 }],
    recentArtifacts: [{ path: `${project}/src/login.ts`, threadId: 'a', updatedAt: 5 }]
  },
  blockers: [
    { kind: 'orphan-process', pids: [51], label: { key: 'continuity.blocker.orphan', vars: { count: 1 } }, simpleLabel: { key: 'continuity.simple.orphan' } },
    { kind: 'failed-turn', threadId: 'a', label: { key: 'continuity.blocker.failed', vars: { title: '登录页改造' } }, simpleLabel: { key: 'continuity.simple.failed', vars: { title: '登录页改造' } } },
    { kind: 'dirty-uncommitted', label: { key: 'continuity.blocker.dirty', vars: { count: 2 } }, simpleLabel: { key: 'continuity.simple.dirty', vars: { count: 2 } } }
  ],
  suggestedNext: { threadId: 'a', action: 'continue-with-relay', label: { key: 'continuity.next.relay', vars: { title: '登录页改造' } } }
}
const render = (developer: boolean, data: ProjectContinuitySnapshot | null = snapshot) => renderToStaticMarkup(createElement(ProjectContinuityView, {
  projectDir: project, developer, snapshot: data, onContinue: vi.fn(), notify: vi.fn(), refresh: vi.fn(async () => {})
}))
const text = (html: string) => html.replace(/<[^>]+>/g, ' ')

describe('ProjectContinuityView', () => {
  it('speaks plainly in simple mode: three sections, one primary button, no engineering terms', () => {
    const html = render(false)
    const visible = text(html)
    for (const heading of ['上次做到哪了', '当前待确认', '继续干', '从上次进度继续', '登录页改造', '表单完成，接口联调中', '有后台程序还在运行']) {
      expect(visible).toContain(heading)
    }
    expect(visible).not.toMatch(/git|pgid|worktree|token|jsonl|relay|feature\/login|abc1234/i)
    expect(html.match(/[\s"]bg-accent-solid(?!-)/g)).toHaveLength(1)
    expect(html).not.toMatch(/backdrop-blur/)
  })

  it('shows Git and agent truth side by side in developer mode', () => {
    const html = render(true)
    const visible = text(html)
    for (const fact of ['feature/login', '未提交 2', '残留工作树 1', '进程 1', 'abc1234', 'Add login form', 'src/login.ts', '未验真', '3 个产出', '失败', '1 个遗留后台进程']) {
      expect(visible).toContain(fact)
    }
    expect(html).toContain('md:grid-cols-2')
    expect(html).toContain('tabular-nums')
    expect(html).not.toMatch(/backdrop-blur/)
  })

  it('stays hidden when there is nothing to pick up', () => {
    const empty: ProjectContinuitySnapshot = { ...snapshot, blockers: [], suggestedNext: undefined,
      agentTruth: { activeThreads: [], recentArtifacts: [] }, workspaceTruth: { ...snapshot.workspaceTruth, isGitRepo: false } }
    expect(render(false, empty)).toBe('')
    expect(render(true, empty)).toBe('')
    expect(render(false, null)).toBe('')
  })

  it('explains a non-Git folder in developer mode instead of failing', () => {
    const plain = { ...snapshot, workspaceTruth: { ...snapshot.workspaceTruth, isGitRepo: false, branch: null, recentCommits: [], dirtySample: [] } }
    expect(text(render(true, plain))).toContain('不是 Git 仓库')
  })
})
