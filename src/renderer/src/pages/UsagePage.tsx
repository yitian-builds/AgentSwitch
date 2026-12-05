import { useCallback, useEffect, useState } from 'react'
import { useAppData } from '../state/AppContext'
import { t } from '../state/i18n'
import { RefreshUsage, UsageView } from '../components/Usage'
import { DialogHeader } from '../components/PageDialog'

export const USAGE_CLOCK_INTERVAL_MS = 30_000

/**
 * Lightweight mount-scoped clock for relative timestamps in the Usage panel.
 * Strictly recalculates display labels only — never triggers IPC or network requests.
 */
export function startUsageClock(onTick: (nowMs: number) => void, intervalMs = USAGE_CLOCK_INTERVAL_MS): () => void {
  const id = setInterval(() => onTick(Date.now()), intervalMs)
  return () => clearInterval(id)
}

/** 用量限额: overview, per-account quota windows and a per-account usage table. */
export function UsagePage({ onClose }: { onClose: () => void }) {
  const { loaded } = useAppData()
  const [refreshToken, setRefreshToken] = useState(0)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    setNowMs(Date.now())
    return startUsageClock(setNowMs, USAGE_CLOCK_INTERVAL_MS)
  }, [])

  const handleRefreshed = useCallback(() => {
    setNowMs(Date.now())
    setRefreshToken((n) => n + 1)
  }, [])

  return (
    <>
      <DialogHeader
        title={t('usage.title')}
        desc={t('usage.desc')}
        actions={<RefreshUsage nowMs={nowMs} onRefreshed={handleRefreshed} />}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {loaded && <UsageView onClose={onClose} refreshToken={refreshToken} nowMs={nowMs} />}
      </div>
    </>
  )
}
