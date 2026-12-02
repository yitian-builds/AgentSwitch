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
  useSettings() // threshold changes re-evaluate the level
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  // reaching the warning threshold (or escalating to danger) opens the popover once by itself
  const driverId = driver?.id ?? null
  const autoLevel = driver ? quotaLevel(driver, snap?.accounts[driver.id], model).level : 'ok'
  useEffect(() => {
    if (!driverId) return
    if (autoLevel === 'ok') return void autoShown.delete(driverId)
    if (autoShown.get(driverId) === autoLevel) return
    autoShown.set(driverId, autoLevel)
    // an outside mousedown closes whichever composer popover is open (model, 扩展…): stay exclusive
    window.dispatchEvent(new MouseEvent('mousedown'))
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
  const detail = [line('5h', five), line('7d', seven)].filter(Boolean) as string[]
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
    <div ref={ref} className="relative shrink-0">
      <button
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="flex h-8 w-6 shrink-0 items-center justify-center rounded-full whitespace-nowrap hover:bg-fill"
        title={[`${driver.name}: ${status}`, ...detail, alt ? t('usage.canSwitch', { name: alt.name }) : ''].filter(Boolean).join('\n')}
        aria-label={`${driver.name}: ${status}`}
      >
        <span className={`h-2 w-2 rounded-full ${dot}`} />
      </button>
      {open && (
        <div className="absolute bottom-10 left-0 z-30 w-fit min-w-[280px] max-w-[min(560px,calc(100vw-32px))] rounded-xl border border-editor-hairline bg-elevated p-3 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,0.14)]">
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
              className="mt-2.5 flex h-8 w-full items-center justify-center gap-1.5 rounded-full bg-accent-solid font-medium text-white hover:bg-accent-solid-hover"
            >
              {t('usage.switchTo')} <ProfileAvatar profile={alt} size={14} /> {alt.name}
            </button>
          ) : (
            <div className="mt-2 text-ink-3">{t('usage.noAlt')}</div>
          )}
        </div>
      )}
    </div>
  )
}
