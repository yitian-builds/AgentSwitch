import { escLayers } from '../lib/escStack'
import { POPOVER_WIDTH_CLASSES, btnRowPrimary } from '../lib/ui'
import { AnchoredPopover } from './AnchoredPopover'
import { useEffect, useRef, useState } from 'react'
import type { ProfileId, ProfileState, QuotaWindow } from '@shared/types'
import { useAppData } from '../state/AppContext'
import { t } from '../state/i18n'
import { useSettings } from '../state/settings'
import { effectiveQuota, fmtReset, liveWindow, quotaLevel, recommendSwitch, useUsage } from '../state/usage'
import { ProfileAvatar } from './common'

/** Level each account's usage popover was last auto-opened at (so closing it sticks). */
const autoShown = new Map<ProfileId, 'warn' | 'danger'>()

/** Amber / red dot beside the driver picker when its quota runs low; click to switch. */
export function QuotaDot({ driver, model, onSwitch }: { driver: ProfileState | null; model?: string | null; onSwitch: (id: ProfileId) => void }) {
  const { profiles } = useAppData()
  const snap = useUsage()
  const { uiMode } = useSettings() // threshold changes re-evaluate the level
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  // reaching the warning threshold (or escalating to danger) opens the popover once by itself
  const driverId = driver?.id ?? null
  const autoLevel = driver ? quotaLevel(driver, snap?.accounts[driver.id], model).level : 'ok'
  useEffect(() => {
    if (!driverId) return
    if (autoLevel === 'ok') return void autoShown.delete(driverId)
    if (autoShown.get(driverId) === autoLevel || escLayers() > 0) return
    autoShown.set(driverId, autoLevel)
    setOpen(true)
  }, [driverId, autoLevel])
  if (!driver) return null
  const u = snap?.accounts[driver.id]
  const { level, reason } = quotaLevel(driver, u, model)
  // always shown: green = fine, gray = no quota data (e.g. API key), orange / red = running low
  const alt = level === 'ok' ? null : recommendSwitch(driver, profiles, snap, model)
  const eff = effectiveQuota(u, model ?? driver.defaultModel)
  const five = liveWindow(eff.fiveHour, undefined, u?.quota?.fetchedAt)
  const seven = liveWindow(eff.sevenDay, undefined, u?.quota?.fetchedAt)
  const line = (which: string, w: QuotaWindow | null) =>
    w && t('usage.remaining', { which, pct: Math.max(0, 100 - Math.round(w.percent)) }) + (w.resetsAt ? t('usage.remainingReset', { time: fmtReset(w.resetsAt) }) : '')
  const weekly = uiMode === 'simple' && seven
    ? t('mode.quota', { pct: Math.max(0, 100 - Math.round(seven.percent)) }) +
      (seven.resetsAt ? t('usage.remainingReset', { time: fmtReset(seven.resetsAt) }) : '')
    : line('7d', seven)
  const detail = [line(uiMode === 'simple' ? t('mode.quotaFiveHours') : '5h', five), weekly].filter(Boolean) as string[]
  const known = !!(five || seven) || level !== 'ok'
  const status = reason ?? (known ? t('usage.okShort') : t('usage.noQuotaShort'))
  const dot =
    level === 'danger'
      ? 'bg-red shadow-[0_0_0_3px_rgba(255,59,48,0.18)]'
      : level === 'warn'
        ? 'bg-orange shadow-[0_0_0_3px_rgba(255,159,10,0.18)]'
        : known
          ? 'bg-green shadow-[0_0_0_3px_rgba(52,199,89,0.16)]'
          : 'bg-ink-3/45'
  return (
    <div className="relative shrink-0">
      <button ref={trigger} type="button" aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="flex h-8 w-6 shrink-0 items-center justify-center rounded-full whitespace-nowrap hover:bg-fill"
        title={[`${driver.name}: ${status}`, ...detail, ...(uiMode === 'simple' && seven ? [line('7d', seven)] : []), alt ? t('usage.canSwitch', { name: alt.name }) : ''].filter(Boolean).join('\n')}
        aria-label={`${driver.name}: ${status}`}
      >
        <span className={`h-2 w-2 rounded-full ${dot}`} />
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} keepFocus
          className={POPOVER_WIDTH_CLASSES.detail + ' wrap-anywhere px-3 py-2.5 text-[12.5px]'}>
          <div className={`min-w-0 font-medium break-words [overflow-wrap:anywhere] ${level === 'danger' ? 'text-danger' : level === 'warn' ? 'text-warn' : known ? 'text-ok' : 'text-ink-2'}`}>
            {driver.name} · {status}
          </div>
          {eff.group && <div className="mt-0.5 min-w-0 break-words [overflow-wrap:anywhere] text-ink-3">{t('usage.group', { name: eff.group.name })}</div>}
          {detail.map((d) => (
            <div key={d} className="mt-0.5 min-w-0 break-words [overflow-wrap:anywhere] text-ink-3">
              {d}
            </div>
          ))}
          {level === 'ok' ? null : alt ? (
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onSwitch(alt.id)
                setOpen(false)
              }}
              className={btnRowPrimary + ' mt-2.5 w-full'}
            >
              {t('usage.switchTo')} <ProfileAvatar profile={alt} size={14} /> {alt.name}
            </button>
          ) : (
            <div className="mt-2 text-ink-3">{t('usage.noAlt')}</div>
          )}
        </AnchoredPopover>
      )}
    </div>
  )
}
