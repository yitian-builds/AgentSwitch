import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  KINDS,
  type CliInstallProgressState,
  type ProfileKind,
  type ProfileState
} from '@shared/types'
import { formatByteSize, formatTransferSpeed, isCliInstallActiveStage } from '@shared/cliInstall'
import { canUseOAuthLogin, getProviderCapabilities } from '@shared/providerCapabilities'
import { useAppActions, useAppData, useAppLayout } from '../state/AppContext'
import { useLayer } from '../lib/escStack'
import { clampAnchoredPopoverPosition } from '../lib/floatingPosition'
import { ENGINE_TONE, KIND_META } from '../lib/ui'
import { KindAvatar } from '../components/common'
import { ChangeKeyModal } from '../components/dialogs'
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDownload,
  IconGear,
  IconRefresh,
  IconSliders,
  IconX,
  Spinner
} from '../components/icons'
import { tildePath } from '../components/ProjectBar'
import { modelLabel } from '../lib/models'
import { useUsage } from '../state/usage'
import { useModelsVersion } from '../state/models'
import { dims, terminals } from '../lib/terminals'
import { t } from '../state/i18n'
import { DialogHeader } from '../components/PageDialog'

/** macOS card material: white, hairline border, barely-there shadow. */
const CARD = 'rounded-xl border border-hairline bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
const btnSolid =
  'inline-flex h-7 items-center justify-center gap-1.5 rounded-lg bg-accent-solid px-3 text-[12.5px] font-medium text-white transition-colors hover:bg-accent-solid-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'
const btnText =
  'inline-flex h-7 items-center rounded-lg px-2.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'
const btnIcon =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink active:bg-black/[0.08] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'

/** One grid for every account row on the page: identity | model | permissions | actions — columns line up across cards. */
const ROW_GRID = 'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 @[610px]:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_auto_auto]'
const NAV_ITEM = 'flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-ink-2 hover:bg-fill aria-pressed:bg-accent/12 aria-pressed:font-medium aria-pressed:text-accent'

/** Small read-only meta pill (click opens the account settings). */
const CHIP =
  'inline-flex h-6 max-w-full min-w-0 items-center gap-1 justify-self-start rounded-md bg-black/[0.045] px-2 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.08] hover:text-ink dark:bg-white/[0.07] dark:hover:bg-white/[0.12]'

const PERM: Record<'cli' | 'edits' | 'full', { key: 'eng.permCli' | 'eng.permEdits' | 'eng.permFull'; cls: string }> = {
  cli: { key: 'eng.permCli', cls: '' },
  edits: { key: 'eng.permEdits', cls: '' },
  full: { key: 'eng.permFull', cls: '!bg-orange/12 !text-warn' }
}

const DOT_COLOR: Record<ProfileState['status'], string> = {
  idle: 'var(--green)',
  running: 'var(--accent)',
  not_logged_in: 'var(--orange)',
  rate_limited: 'var(--red)',
  uninstalled: 'var(--muted-dot)'
}
/** Tag shown only when something needs attention (healthy rows just get the dot). */
const alertOf = (s: ProfileState['status'] | 'login'): { label: string; cls: string } | undefined =>
  ({
    login: { label: t('status.loggingIn'), cls: 'bg-accent/10 text-info' },
    not_logged_in: { label: t('status.notLoggedIn'), cls: 'bg-orange/12 text-warn' },
    rate_limited: { label: t('status.rateLimited'), cls: 'bg-red/10 text-danger' },
    uninstalled: { label: t('status.uninstalled'), cls: 'bg-black/[0.05] text-ink-3' },
    running: { label: t('status.running'), cls: 'bg-accent/10 text-info' }
  })[s as 'login']

export function EnginesPage({ onClose }: { onClose: () => void }) {
  const { profiles, loaded, kindState } = useAppData()
  const { engineFocus } = useAppLayout()
  const [selected, setSelected] = useState<ProfileKind | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const target = engineFocus?.target
  const focusedKind = KINDS.find((kind) => kind === target) ?? profiles.find((profile) => profile.id === target)?.kind

  useEffect(() => {
    if (focusedKind) setSelected(focusedKind)
  }, [engineFocus, focusedKind])

  const select = (kind: ProfileKind | null) => {
    setSelected(kind)
    if (scroll.current) scroll.current.scrollTop = 0
  }
  const groups = KINDS.map((kind) => ({ kind, accounts: profiles.filter((p) => p.kind === kind) }))

  return (
    <>
      <DialogHeader title={t('eng.title')} desc={t('eng.desc')} onClose={onClose} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <nav aria-label={t('eng.title')} className="w-[min(216px,30%)] shrink-0 space-y-1 overflow-y-auto border-r border-hairline bg-surface-2/60 p-3">
          <button type="button" className={NAV_ITEM} aria-pressed={selected === null} onClick={() => select(null)}>
            <span className="min-w-0 flex-1">{t('eng.all')}</span>
            {loaded && <span className="rounded-full bg-fill px-1.5 text-[11px] tabular-nums">{profiles.length}</span>}
          </button>
          {loaded && groups.map(({ kind, accounts }) => {
            const state = kindState(kind)
            const status = state?.installing ? 'eng.installingBadge' : state?.binaryPath ? 'eng.installed' : 'eng.notInstalled'
            return (
              <button key={kind} type="button" className={NAV_ITEM} aria-pressed={selected === kind} onClick={() => select(kind)}>
                <KindAvatar kind={kind} size={20} />
                <span className="min-w-0 flex-1 truncate" title={KIND_META[kind].cli}>{KIND_META[kind].cli}</span>
                <span role="img" aria-label={t(status)} title={t(status)}
                  className={`size-1.5 shrink-0 rounded-full ${state?.installing ? 'bg-accent' : state?.binaryPath ? 'bg-green' : 'bg-muted-dot'}`} />
                <span className="rounded-full bg-fill px-1.5 text-[11px] tabular-nums">{accounts.length}</span>
              </button>
            )
          })}
        </nav>
        <div ref={scroll} className="@container min-h-0 min-w-0 flex-1 overflow-y-auto px-7 py-5">
          {loaded && (
            <div className="grid gap-5">
              {groups.map(({ kind, accounts }) => (
                <EngineGroup key={kind} kind={kind} accounts={accounts} hidden={selected !== null && selected !== kind} />
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  )
}

/** Briefly highlights an element when another page navigates here with a focus target. */
function useFlash(match: (target: string) => boolean): boolean {
  const { engineFocus } = useAppLayout()
  const [flashed, setFlashed] = useState<typeof engineFocus>(null)
  useEffect(() => {
    if (!engineFocus || !match(engineFocus.target)) return
    setFlashed(engineFocus)
    const timer = setTimeout(() => setFlashed(null), 1600)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineFocus])
  return flashed !== null && flashed === engineFocus
}

function scrollToEngineTarget(element: HTMLElement | null) {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  element?.scrollIntoView({ behavior: reduceMotion ? 'instant' : 'smooth', block: 'center' })
}

const ENGINE_BAR_COLOR: Record<ProfileKind, string> = {
  claude: 'var(--engine-claude)',
  codex: 'var(--engine-codex)',
  gemini: 'var(--engine-gemini)',
  kiro: 'var(--engine-kiro)',
  reasonix: 'var(--engine-reasonix)'
}

function formatEta(seconds: number): string {
  if (seconds < 60) return t('eng.install.etaSec', { s: seconds })
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? t('eng.install.etaMinSec', { m: mins, s: rem }) : t('eng.install.etaMin', { m: mins })
}

function CliInstallPanel({
  kind,
  state,
  onCancel,
  onRetry,
  onDismiss,
  onOpenProxySettings
}: {
  kind: ProfileKind
  state: CliInstallProgressState
  onCancel: () => void
  onRetry: () => void
  onDismiss: () => void
  onOpenProxySettings: () => void
}) {
  const { toast } = useAppActions()
  const [cancelling, setCancelling] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const cliName = KIND_META[kind].cli
  const isUpdate = state.action === 'update'
  const active = isCliInstallActiveStage(state.stage)

  useEffect(() => {
    if (!active) setCancelling(false)
  }, [active])

  if (state.stage === 'idle') return null

  if (state.stage === 'success') {
    const ver = state.installedVersion ? `v${state.installedVersion.replace(/^v/i, '')}` : ''
    return (
      <div className="flex items-center gap-2.5 border-b border-hairline bg-ok-soft px-4 py-2.5">
        <IconCheck size={14} className="shrink-0 text-ok" />
        <div className="flex min-w-0 flex-1 items-baseline gap-2 text-[12.5px] font-medium text-ink">
          <span>{isUpdate ? t('eng.install.doneUpdate', { cli: cliName }) : t('eng.install.doneInstall', { cli: cliName })}</span>
          {ver && <span className="font-mono text-[12px] font-normal text-ok tabular-nums">{ver}</span>}
        </div>
        <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
          <IconX size={12} />
        </button>
      </div>
    )
  }

  if (state.stage === 'cancelled') {
    return (
      <div className="flex items-center gap-2.5 border-b border-hairline bg-surface-2 px-4 py-2.5">
        <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">
          {isUpdate ? t('eng.install.cancelledUpdate') : t('eng.install.cancelledInstall')}
        </span>
        <button type="button" className={btnText + ' h-6 px-2 text-[12px]'} onClick={onRetry}>
          <IconRefresh size={12} className="mr-1" /> {t('eng.install.retry')}
        </button>
        <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
          <IconX size={12} />
        </button>
      </div>
    )
  }

  if (state.stage === 'error') {
    const copyLog = async () => {
      if (!state.detailLog) return
      await window.agentswitch.sys.copy(state.detailLog)
      setCopied(true)
      toast({ kind: 'success', title: t('eng.install.logCopied') })
      setTimeout(() => setCopied(false), 1500)
    }
    const showRouteBreakdown = Boolean(state.directError && (state.proxyError || state.noProxyDetected))
    return (
      <div className="border-b border-hairline bg-danger-soft px-4 py-3">
        <div className="flex items-start gap-2.5">
          <IconAlert size={15} className="mt-0.5 shrink-0 text-danger" />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold text-ink">
              {isUpdate ? t('eng.install.failedUpdate', { cli: cliName }) : t('eng.install.failedInstall', { cli: cliName })}
            </div>
            {state.errorMessage && (
              <div className="mt-0.5 text-[12px] leading-relaxed text-ink-2">{state.errorMessage}</div>
            )}
            {showRouteBreakdown && (
              <div className="mt-1.5 space-y-0.5 text-[11.5px] leading-relaxed text-ink-3">
                <div>{t('eng.install.directErrorLine', { reason: state.directError ?? '' })}</div>
                <div>
                  {state.proxyError
                    ? t('eng.install.proxyErrorLine', { reason: state.proxyError })
                    : t('eng.install.noProxyLine')}
                </div>
              </div>
            )}
          </div>
          <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
            <IconX size={12} />
          </button>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-[25px]">
          <button type="button" className={btnSolid + ' h-6.5 px-2.5 text-[12px]'} onClick={onRetry}>
            <IconRefresh size={12} /> {t('eng.install.retry')}
          </button>
          {state.noProxyDetected && (
            <button
              type="button"
              className="inline-flex h-6.5 items-center rounded-lg border border-hairline bg-surface px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-fill"
              onClick={onOpenProxySettings}
            >
              {t('eng.install.openProxySettings')}
            </button>
          )}
          {state.detailLog && (
            <button
              type="button"
              aria-expanded={detailsOpen}
              className={btnText + ' h-6.5 gap-1 px-2 text-[12px]'}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              <span>{detailsOpen ? t('eng.install.hideDetails') : t('eng.install.viewDetails')}</span>
              <IconChevronDown size={12} className={`transition-transform duration-150 ${detailsOpen ? '' : '-rotate-90'}`} />
            </button>
          )}
        </div>
        {detailsOpen && state.detailLog && (
          <div className="mt-2.5 ml-[25px] overflow-hidden rounded-lg border border-hairline bg-surface">
            <div className="flex h-7 items-center justify-between border-b border-hairline bg-surface-2 px-2.5">
              <span className="text-[11px] font-medium text-ink-3">{t('eng.install.detailsTitle')}</span>
              <button
                type="button"
                className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-fill hover:text-ink"
                onClick={() => void copyLog()}
              >
                {copied ? <IconCheck size={11} className="text-ok" /> : <IconCopy size={11} />}
                <span>{t('eng.install.copyLog')}</span>
              </button>
            </div>
            <pre className="max-h-36 overflow-y-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-2 select-text">
              {state.detailLog}
            </pre>
          </div>
        )}
      </div>
    )
  }

  // Active stages: checking / downloading / installing / verifying
  const headline =
    state.stage === 'checking'
      ? t('eng.install.stageChecking')
      : state.stage === 'installing'
        ? t('eng.install.stageInstalling')
        : state.stage === 'verifying'
          ? t('eng.install.stageVerifying')
          : isUpdate
            ? t('eng.install.stageUpdating', { cli: cliName })
            : t('eng.install.stageDownloading', { cli: cliName })

  const routeLabel = state.route === 'proxy' ? t('eng.install.routeProxy') : state.route === 'direct' ? t('eng.install.routeDirect') : null
  const determinate = state.stage === 'downloading' && state.percent !== null
  const barWidth = determinate ? Math.min(100, Math.max(2, state.percent ?? 0)) : 34

  const leftMetric = (() => {
    if (state.stage === 'downloading') {
      if (state.percent !== null && state.totalBytes !== null && state.totalBytes > 0) {
        return `${state.percent}% · ${formatByteSize(state.downloadedBytes)} / ${formatByteSize(state.totalBytes)}`
      }
      if (state.downloadedBytes > 0) {
        return t('eng.install.downloadedOnly', { size: formatByteSize(state.downloadedBytes) })
      }
      return t('eng.install.connecting')
    }
    if (state.stage === 'checking') return t('eng.install.checkingHint')
    if (state.stage === 'installing') return t('eng.install.installingHint')
    return t('eng.install.verifyingHint')
  })()

  const rightMetric = (() => {
    if (state.stage === 'downloading' && state.bytesPerSecond > 0) {
      const speed = formatTransferSpeed(state.bytesPerSecond)
      return state.etaSeconds !== null && state.etaSeconds > 0 ? `${speed} · ${formatEta(state.etaSeconds)}` : speed
    }
    return ''
  })()

  return (
    <div className="border-b border-hairline bg-surface-2 px-4 py-3">
      <div className="flex items-center gap-2">
        <Spinner size={13} className={`shrink-0 ${ENGINE_TONE[kind].text}`} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[12.5px] font-medium text-ink">{headline}</span>
          {state.targetVersion && (
            <span className="font-mono text-[11.5px] text-ink-3 tabular-nums">
              v{state.targetVersion.replace(/^v/i, '')}
            </span>
          )}
          {routeLabel && (
            <span
              className={`inline-flex h-4.5 items-center rounded-md border px-1.5 text-[11px] font-medium ${
                state.route === 'proxy'
                  ? 'border-hairline bg-warn-soft text-warn'
                  : 'border-hairline bg-surface text-ink-2'
              }`}
            >
              {routeLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          className={btnText + ' h-6 shrink-0 px-2 text-[12px]'}
          disabled={cancelling}
          onClick={() => {
            setCancelling(true)
            onCancel()
          }}
        >
          {cancelling ? t('eng.install.cancelling') : t('common.cancel')}
        </button>
      </div>

      {state.fallbackReason && state.route === 'proxy' && (
        <div className="mt-1.5 text-[11.5px] leading-snug text-warn">
          {t('eng.install.fallbackNotice', { reason: state.fallbackReason })}
        </div>
      )}

      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={determinate ? state.percent ?? 0 : undefined}
        className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-fill"
      >
        {determinate ? (
          <div
            className="h-full rounded-full transition-[width] duration-150 ease-out"
            style={{ width: `${barWidth}%`, backgroundColor: ENGINE_BAR_COLOR[kind] }}
          />
        ) : (
          <div
            className="h-full w-1/3 rounded-full xfer-indeterminate"
            style={{ backgroundColor: ENGINE_BAR_COLOR[kind] }}
          />
        )}
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-3 text-[11.5px] text-ink-3 tabular-nums">
        <span className="truncate">{leftMetric}</span>
        {rightMetric && <span className="shrink-0 font-medium text-ink-2">{rightMetric}</span>}
      </div>
    </div>
  )
}

function EngineGroup({ kind, accounts, hidden }: { kind: ProfileKind; accounts: ProfileState[]; hidden: boolean }) {
  const { kindState, cliVersions, cliInstallStates } = useAppData()
  const { engineFocus } = useAppLayout()
  const { install, cancelInstall, dismissInstallState, openSettings, refresh, toast, openCliConfig, openAddAccount } = useAppActions()
  const meta = KIND_META[kind]
  const ks = kindState(kind)
  const ref = useRef<HTMLElement>(null)
  const installed = !!ks?.binaryPath
  const installState = cliInstallStates[kind]
  const installing = !!ks?.installing || (installState ? isCliInstallActiveStage(installState.stage) : false)
  const version = cliVersions[kind]
  const [checking, setChecking] = useState(false)
  const flash = useFlash((t) => t === kind || accounts.some((a) => a.id === t))

  useEffect(() => {
    if (flash && !hidden && engineFocus?.target === kind) scrollToEngineTarget(ref.current)
  }, [flash, hidden, engineFocus, kind])

  const recheck = async () => {
    setChecking(true)
    const s = await refresh()
    setChecking(false)
    const found = !!s.kinds.find((k) => k.kind === kind)?.binaryPath
    toast({
      kind: found ? 'success' : 'warn',
      title: found ? t('eng.found', { cli: meta.cli }) : t('eng.notFound', { cli: meta.cli })
    })
  }

  return (
    <section ref={ref} hidden={hidden} className={`${CARD} transition-shadow duration-300 ${flash ? 'ring-4 ring-orange/25' : ''}`}>
      {/* CLI title bar */}
      <div className="flex h-[52px] items-center gap-3 rounded-t-xl border-b border-hairline bg-surface-2 pr-3 pl-4">
        <KindAvatar kind={kind} size={26} />
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className={`shrink-0 text-[14px] font-semibold ${ENGINE_TONE[kind].text}`}>{meta.cli}</span>
          {installing ? (
            <span className="truncate text-[12px] text-ink-3">{installed ? t('eng.updating') : t('eng.installing')}</span>
          ) : installed ? (
            version && (
              <span className="text-[12px] text-ink-3 tabular-nums" title={ks?.binaryPath ?? undefined}>
                v{version.replace(/^v/, '')}
              </span>
            )
          ) : (
            <span className="text-[12px] text-ink-3">{t('eng.notInstalled')}</span>
          )}
        </div>
        {installing ? (
          <span className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] font-medium ${ENGINE_TONE[kind].soft} ${ENGINE_TONE[kind].text}`}>
            <Spinner size={12} /> {installed ? t('eng.updatingBadge') : t('eng.installingBadge')}
          </span>
        ) : installed ? (
          (!getProviderCapabilities(kind).isUnmaintained || ks?.updateCommand) && <button className={btnText} onClick={() => void install(kind, true)} title={ks?.updateCommand || ks?.installCommand}>
            {t('eng.checkUpdate')}
          </button>
        ) : (
          <>
            <button className={btnText} onClick={() => void recheck()} disabled={checking} title={t('eng.recheckHint')}>
              {checking ? <Spinner size={12} /> : t('eng.recheck')}
            </button>
            <button className={btnSolid} onClick={() => void install(kind)} title={ks?.installCommand}>
              <IconDownload size={13} /> {t('eng.install')}
            </button>
          </>
        )}
        <button type="button" className={btnIcon} onClick={() => openCliConfig(kind)} title={t('eng.cliSettings')} aria-label={t('eng.cliSettings')}>
          <IconGear size={16} strokeWidth={1.6} />
        </button>
      </div>

      {installState && (
        <CliInstallPanel
          kind={kind}
          state={installState}
          onCancel={() => void cancelInstall(kind)}
          onRetry={() => void install(kind, installState.action === 'update')}
          onDismiss={() => dismissInstallState(kind)}
          onOpenProxySettings={() => openSettings('general')}
        />
      )}

      {getProviderCapabilities(kind).isUnmaintained && (
        <div className="px-4 pt-3 text-[12px] text-ink-3">
          {!installed && <code className="mr-2">npm i -g reasonix</code>}
          {t('reasonix.unmaintained')}
        </div>
      )}
      {accounts.length === 0 ? (
        <div className="px-4 py-5 text-[13px] text-ink-3">{t('eng.noAccounts', { name: meta.name })}</div>
      ) : (
        <div className="divide-y divide-black/[0.05]">
          {accounts.map((a) => (
            <AccountRow key={a.id} account={a} cliReady={installed && !installing} />
          ))}
        </div>
      )}

      <button
        type="button"
        onClick={() => openAddAccount(kind)}
        className="flex h-10 w-full items-center gap-2 rounded-b-xl border-t border-hairline px-4 text-left text-[12.5px] font-medium text-ink-3 transition-colors hover:bg-black/[0.02] hover:text-accent active:bg-black/[0.04]"
      >
        <span className="text-[15px] leading-none">+</span>
        {t('eng.addAccount', { name: meta.name })}
      </button>
    </section>
  )
}

function AccountRow({ account: a, cliReady }: { account: ProfileState; cliReady: boolean }) {
  const { engineFocus } = useAppLayout()
  const { openLogin, openConfig, openDrawer, removeAccount, toast } = useAppActions()
  useModelsVersion() // model labels resolve once the list is cached
  const flash = useFlash((t) => t === a.id)
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (flash && engineFocus?.target === a.id) scrollToEngineTarget(row.current)
  }, [flash, engineFocus, a.id])
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(a.name)
  useEffect(() => setName(a.name), [a.name])
  const loggingIn = a.sessionMode === 'login'
  const usage = useUsage()?.accounts[a.id]
  const kiroIdentity = a.kind === 'kiro' && a.loggedIn && !a.apiKey ? [usage?.email, usage?.planType].filter(Boolean).join(' · ') : ''
  const alert = alertOf(loggingIn ? 'login' : a.status)
  const [changingKey, setChangingKey] = useState(false)
  const keyAcct = !!a.apiKey
  const oauth = canUseOAuthLogin(a.kind)
  const canChangeKey = keyAcct || (!oauth && !a.imported)
  const host = (u?: string) => {
    try {
      return u ? new URL(u).host : ''
    } catch {
      return u ?? ''
    }
  }
  const where = !oauth && a.imported && !a.loggedIn ? t('reasonix.setupHint') : keyAcct
    ? a.apiKey!.provider === 'deepseek'
      ? `DeepSeek · ${t('apikey.badge')}`
      : a.apiKey!.provider === 'custom'
        ? `${t('acct.customName', { n: '' }).trim()} · ${host(a.apiKey!.baseUrl)}`
        : t('apikey.badge')
    : (a.imported ? t('eng.whereImported', { dir: tildePath(a.resolvedConfigDir) }) : t('eng.whereOwn', { dir: tildePath(a.resolvedConfigDir) }))
  const perm = PERM[a.autoApprove === 'full' || a.autoApprove === 'edits' ? a.autoApprove : 'cli']
  const model = modelLabel(a.defaultModel, a.id)

  const commitRename = async () => {
    setEditing(false)
    const n = name.trim()
    if (!n || n === a.name) return setName(a.name)
    await window.agentswitch.profiles.update(a.id, { name: n })
    toast({ kind: 'success', title: t('eng.renamed', { name: n }) })
  }

  /** The account's isolated shell in the debug drawer (reuses a live one). */
  const openTerminal = async () => {
    try {
      if (a.sessionMode !== 'shell') await window.agentswitch.pty.start({ profileId: a.id, mode: 'shell', ...dims(a.id) })
      openDrawer(a.id)
      requestAnimationFrame(() => terminals.get(a.id)?.focus())
    } catch (e) {
      toast({ kind: 'error', title: t('dbg.startFailed'), desc: String(e) })
    }
  }

  return (
    <div ref={row} className={`${ROW_GRID} min-h-[60px] px-4 py-2.5 transition-colors duration-300 ${flash ? 'bg-warn-soft' : ''}`}>
      {/* identity: dot · name · status, then where its config lives */}
      <div className="col-span-full min-w-0 @[610px]:col-span-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: loggingIn ? DOT_COLOR.running : DOT_COLOR[a.status] }} />
          {editing ? (
            <input
              autoFocus
              className="h-7 w-full max-w-[240px] rounded-md bg-surface px-2 text-[14px] font-semibold text-ink ring-2 ring-accent/40 outline-none select-text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitRename()
                if (e.key === 'Escape') {
                  setName(a.name)
                  setEditing(false)
                }
              }}
            />
          ) : (
            <span className="truncate text-[14px] font-semibold text-ink" onDoubleClick={() => setEditing(true)} title={t('eng.dblRename')}>
              {a.name}
            </span>
          )}
          {alert && <span className={`shrink-0 rounded-md px-1.5 py-px text-[11px] font-medium ${alert.cls}`}>{alert.label}</span>}
        </div>
        <div className="mt-0.5 truncate pl-3.5 text-[12px] text-ink-3" title={[kiroIdentity, a.resolvedConfigDir].filter(Boolean).join(' · ')}>
          {kiroIdentity || where}
        </div>
      </div>

      {/* core config: default model · permissions */}
      <button className={CHIP} onClick={() => openConfig(a.id)} title={`${t('eng.defaultModelHint')} · ${model}`}>
        <span className="truncate">{model}</span>
      </button>
      <button className={`${CHIP} ${perm.cls}`} onClick={() => openConfig(a.id)} title={t('eng.permHint')}>
        <span className="truncate">{t(perm.key)}</span>
      </button>

      {/* actions */}
      <div className="flex items-center justify-end gap-0.5">
        {canChangeKey && !a.loggedIn ? (
          <button className={btnSolid} onClick={() => setChangingKey(true)}>
            {t('apikey.change')}
          </button>
        ) : a.loggedIn ? (
          <button type="button" className={btnIcon} onClick={() => openConfig(a.id)} title={t('eng.accountSettings')} aria-label={t('eng.accountSettings')}>
            <IconSliders size={15} />
          </button>
        ) : !oauth ? (
          <button className={btnSolid} disabled={!cliReady} onClick={() => void openTerminal()} title={t('reasonix.setupHint')}>
            {t('eng.openTerminal')}
          </button>
        ) : (
          <button className={btnSolid} disabled={!cliReady || loggingIn} onClick={() => openLogin(a.id)} title={cliReady ? undefined : t('eng.installFirst')}>
            {loggingIn ? t('eng.loggingIn') : t(a.kind === 'kiro' ? 'eng.kiroLogin' : 'eng.login')}
          </button>
        )}
        <RowMenu
          items={[
            ...(canChangeKey
              ? [{ label: t('apikey.change'), run: () => setChangingKey(true) }]
              : a.loggedIn && oauth
                ? [{ label: t('eng.relogin'), run: () => openLogin(a.id), disabled: !cliReady || loggingIn }]
                : []),
            ...(a.loggedIn ? [] : [{ label: t('eng.accountSettings'), run: () => openConfig(a.id) }]),
            { label: t('eng.openTerminal'), run: () => void openTerminal() },
            { label: t('common.rename'), run: () => setEditing(true) },
            { label: t('eng.deleteAccount'), run: () => void removeAccount(a.id), destructive: true }
          ]}
        />
      </div>
      {changingKey && <ChangeKeyModal profile={a} onClose={() => setChangingKey(false)} />}
    </div>
  )
}

function RowMenu({ items }: { items: { label: string; run: () => void; destructive?: boolean; disabled?: boolean }[] }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<CSSProperties>({})
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useLayer({ onEsc: close, onClose: close, active: open })

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return
    const anchor = triggerRef.current.getBoundingClientRect()
    const clamped = clampAnchoredPopoverPosition({
      anchor,
      popoverWidth: menuRef.current.offsetWidth,
      popoverHeight: menuRef.current.scrollHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      placement: 'bottom-end',
      gap: 6,
      margin: 8
    })
    setPos({ left: clamped.left, top: clamped.top, maxHeight: clamped.maxHeight })
  }, [open, items.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !triggerRef.current?.contains(e.target) && !menuRef.current?.contains(e.target)) close()
    }
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return
      close()
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, close])

  return (
    <div className="relative flex justify-end">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('common.more')}
        className={btnIcon + ` ${open ? 'bg-black/[0.05] text-ink' : ''}`}
        onClick={() => setOpen((o) => !o)}
        title={t('common.more')}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="5.5" cy="12" r="1.6" />
          <circle cx="12" cy="12" r="1.6" />
          <circle cx="18.5" cy="12" r="1.6" />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={pos}
          className="fixed z-[70] w-fit min-w-[180px] max-w-[min(480px,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-xl border border-editor-hairline bg-elevated p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.14)]"
        >
          {items.map((it, i) => (
            <div key={it.label}>
              {it.destructive && i > 0 && <div className="mx-2 my-1 h-px bg-hairline" />}
              <button
                type="button"
                role="menuitem"
                title={it.label}
                disabled={it.disabled}
                className={`flex h-8 w-full min-w-0 items-center rounded-md px-2.5 text-left text-[13px] disabled:opacity-40 ${it.destructive ? 'text-danger hover:bg-danger-soft' : 'text-ink enabled:hover:bg-accent-solid enabled:hover:text-white'}`}
                onClick={() => {
                  setOpen(false)
                  it.run()
                }}
              >
                <span className="min-w-0 flex-1 truncate whitespace-nowrap">{it.label}</span>
              </button>
            </div>
          ))}
        </div>,
        document.body
      )}
    </div>
  )
}
