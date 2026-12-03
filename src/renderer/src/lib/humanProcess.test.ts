import { expect, it } from 'vitest'
import type { Activity, PendingPermission } from '@shared/chat'
import { describePermissionHuman, summarizeActivitiesHuman } from './humanProcess'

it('summarizes concurrent operations and keeps step labels independent of raw commands', () => {
  const items: Activity[] = [
    { type: 'read', target: '/private/guide.md', status: 'running' },
    { type: 'read', target: '/private/report.md', status: 'running' },
    { type: 'run', target: 'pwd', status: 'done' },
    { type: 'write', target: '/private/result.md', status: 'error' }
  ]
  expect(summarizeActivitiesHuman(items, 'zh-CN', true)).toEqual({
    summary: '正在查阅 2 份资料…',
    steps: ['查阅资料 guide.md', '查阅资料 report.md', '运行一项操作', '修改文件 result.md']
  })
  const done = items.map((item) => item.status === 'running' ? { ...item, status: 'done' as const } : item)
  expect(summarizeActivitiesHuman(done, 'zh-CN', false).summary).toBe('已查阅 2 份资料 · 已完成 1 项操作')
})

it('describes known effects and keeps unknown operations and questions accurate', () => {
  const permission: PendingPermission = {
    t: 'permission', kind: 'approval', requestId: 'read', title: 'read_file',
    detail: '/private/报价单.xlsx', options: [], expiresAt: 1
  }
  expect(describePermissionHuman(permission, 'zh-CN')).toBe('AI 希望读取文件「报价单.xlsx」')
  expect(describePermissionHuman({ ...permission, title: 'run_command', detail: 'pwd' }, 'zh-CN')).toBe('AI 希望运行一条命令')
  expect(describePermissionHuman({ ...permission, title: 'unknown' }, 'zh-CN')).toBe('AI 希望执行一项需要你批准的操作')
  expect(describePermissionHuman({ ...permission, kind: 'question', title: 'Continue?' }, 'en')).toBe('Continue?')
})
