import type { Activity, PendingPermission } from '@shared/chat'
import { translate, type Locale } from '@shared/i18n'

function fileName(path: string): string {
  return path.trim().split(/[\\/]/u).filter(Boolean).at(-1) ?? ''
}

export function summarizeActivitiesHuman(items: readonly Activity[], locale: Locale, live: boolean) {
  const completed = { read: 0, search: 0, write: 0, run: 0, tool: 0 }
  const running = { read: 0, search: 0, write: 0, run: 0, tool: 0 }
  const steps = items.map((activity) => {
    if (activity.status === 'running') running[activity.type]++
    else if (activity.status !== 'error') completed[activity.type]++
    const target = activity.type === 'read' || activity.type === 'write' ? fileName(activity.target) : ''
    return translate(locale, `human.step.${activity.type}`, { target })
  })
  const counts = live ? running : completed
  const parts = (Object.keys(counts) as Activity['type'][]).flatMap((type) => counts[type]
    ? [translate(locale, live ? `human.running.${type}` : `human.done.${type}`, { n: counts[type] })]
    : [])
  if (!parts.length && live) {
    parts.push(translate(locale, 'human.working'))
  }
  return { summary: parts.join(' · '), steps }
}

export function describePermissionHuman(permission: PendingPermission, locale: Locale, activity?: Activity): string {
  if (permission.kind === 'question') return permission.title
  const operation = permission.title.trim().toLowerCase().replace(/[- ]+/gu, '_')
  const readable = activity?.type === 'read' || /^(read|read_file|readfile|fs_read)$/u.test(operation)
  const writable = activity?.type === 'write' || /^(write|write_file|writefile|edit_file|apply_patch|fs_write)$/u.test(operation)
  const target = activity?.target || permission.detail
  const name = target && !/[\r\n]/u.test(target) ? fileName(target) : ''
  if ((readable || writable) && name) return translate(locale, readable ? 'human.permission.read' : 'human.permission.write', { name })
  if (activity?.type === 'run' || /^(run|run_command|execute|execute_command|shell|bash|terminal)$/u.test(operation)) {
    return translate(locale, 'human.permission.run')
  }
  return translate(locale, 'human.permission.generic')
}
