import { useEffect, useRef, useState } from 'react'
import type { PullRequest, PullRequestChecks } from '@shared/types'
import { desktopToolbarButton, menuItemCls } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import { attachReviewEvidence } from '../state/reviewNotes'
import { AnchoredPopover } from './AnchoredPopover'
import { IconAlert, IconCheck, IconClock, IconArrowRight, Spinner } from './icons'

const bucketLabel = {
  pass: 'ci.passed', fail: 'ci.failed', pending: 'ci.pending', skipping: 'ci.skipped', cancel: 'ci.canceled'
} as const

export function PrChecksBadge({ threadId, pr }: { threadId: string; pr: PullRequest }) {
  const [snapshot, setSnapshot] = useState<PullRequestChecks | null>(null)
  const [open, setOpen] = useState(false)
  const [attaching, setAttaching] = useState<number | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const { toast } = useAppActions()
  useEffect(() => {
    setSnapshot(null)
    const { chat } = window.agentswitch
    const unlisten = chat.onPrChecks((update) => {
      if (!update.noticeOnly && update.threadId === threadId && (!update.snapshot || update.snapshot.url === pr.url)) setSnapshot(update.snapshot)
    })
    const refresh = () => { void chat.watchPrChecks(threadId).catch(() => {}) }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      unlisten()
      window.removeEventListener('focus', refresh)
      void chat.watchPrChecks(null).catch(() => {})
    }
  }, [threadId, pr.url])

  const checks = snapshot?.checks ?? []
  const pending = checks.some((check) => check.bucket === 'pending')
  const failures = checks.filter((check) => check.bucket === 'fail' || check.bucket === 'cancel').length
  const label = pending ? t('ci.pending') : failures ? t('ci.failures', { n: failures })
    : checks.some((check) => check.bucket === 'pass') ? t('ci.passed') : checks.length ? t('ci.skipped') : t('ci.none')
  const tone = pending ? 'text-info' : failures ? 'text-danger' : checks.some((check) => check.bucket === 'pass') ? 'text-ok' : 'text-ink-2'
  const Icon = pending || !checks.length ? IconClock : failures ? IconAlert : checks.every((check) => check.bucket === 'skipping') ? IconClock : IconCheck

  async function attach(index: number) {
    if (!snapshot || attaching !== null) return
    const check = snapshot.checks[index]
    setAttaching(index)
    try {
      const result = await window.agentswitch.chat.attachPrCheck(threadId, snapshot.headSha, index, check.name, check.link)
      if (!result.ok || !await attachReviewEvidence(threadId, result.value)) {
        toast({ kind: 'error', title: t('ci.attachFailed') })
        return
      }
      setOpen(false)
    } catch {
      toast({ kind: 'error', title: t('ci.attachFailed') })
    } finally {
      setAttaching(null)
    }
  }

  return <div className="as-no-drag no-drag shrink-0">
    <button type="button" ref={trigger} className={`${desktopToolbarButton} gap-1 whitespace-nowrap tabular-nums ${tone}`}
      aria-expanded={open} title={`#${pr.number} · ${label}`} onClick={() => setOpen(!open)}>
      <span>#{pr.number}</span><Icon size={14} strokeWidth={1.75} aria-hidden="true" />
      {!pending && failures > 0 && <span>{failures}</span>}
    </button>
    {open && <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="bottom-end"
      className="as-popover-wide max-h-[60vh] overflow-y-auto">
      <div className="flex items-center gap-2 px-2 py-1 text-[12px] font-medium tabular-nums">
        <span className="min-w-0 truncate">#{pr.number} · {label}</span>
        <button type="button" className="ml-auto shrink-0 text-accent" title={t('ci.github')} aria-label={t('ci.github')}
          onClick={() => void window.agentswitch.sys.openExternal(pr.url)}><IconArrowRight size={14} /></button>
      </div>
      {checks.map((check, index) => {
        const ms = Date.parse(check.completedAt) - Date.parse(check.startedAt)
        const seconds = Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : null
        return <div key={index} className="border-t border-hairline px-2 py-1.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2">
            <span title={check.name} className="min-w-0 flex-1 truncate text-ink">{check.name}</span>
            <span className="shrink-0 whitespace-nowrap text-ink-2 tabular-nums">{t(bucketLabel[check.bucket])}
              {seconds !== null && ` · ${t('ci.seconds', { n: seconds })}`}</span>
          </div>
          {check.workflow && <p className="truncate text-ink-2" title={check.workflow}>{check.workflow}</p>}
          <div className="flex flex-wrap gap-x-2">
            {check.link && <button type="button" className="min-w-0 truncate py-0.5 text-accent hover:underline"
              onClick={() => void window.agentswitch.sys.openExternal(check.link)}>{t('ci.github')}</button>}
            {(check.bucket === 'fail' || check.bucket === 'cancel') && <button type="button" className={menuItemCls() + ' min-w-0'}
              disabled={attaching !== null} aria-busy={attaching === index} onClick={() => void attach(index)}>
              {attaching === index && <Spinner size={12} />}
              <span className="min-w-0 truncate">{t(attaching === index && check.actions ? 'ci.downloading' : check.actions ? 'ci.fix' : 'ci.sendLink')}</span>
            </button>}
          </div>
        </div>
      })}
    </AnchoredPopover>}
  </div>
}
