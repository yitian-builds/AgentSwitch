import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  normalizeAuthorizationHeader,
  normalizeBearerToken,
  type CapabilityAuthErrorCode,
  type CapabilityCliMatrixEntry,
  type CapabilityItem,
  type OAuthAllowlistCompatName
} from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { useEscape } from '../lib/escStack'
import {
  cancelCapabilityOAuth,
  cancelPendingCapabilityOAuth,
  checkCapabilityPermission,
  confirmCapabilityOAuthAllowlist,
  openCapabilityPermissionSettings,
  revokeCapabilityAuth,
  saveCapabilityAuthSecrets,
  setCapabilityEnabled,
  setCapabilitySharedClis,
  startCapabilityOAuth,
  trustCapabilityScript,
  useCapabilityOAuthProgress
} from '../state/capabilities'
import { t } from '../state/i18n'
import { useSettings } from '../state/settings'
import { Switch } from './common'
import { IconChevronDown, IconChevronRight, IconExternal, IconPlus, IconX, Spinner } from './icons'

/** 5-engine semantic colors (strictly 5px micro-dots and lightweight pills; never large fills). */
export const CLI_SEMANTIC: Record<ProfileKind, { label: string; color: string }> = {
  claude: { label: 'Claude', color: '#D97757' },
  codex: { label: 'Codex', color: '#10B981' },
  gemini: { label: 'Gemini', color: '#3B82F6' },
  reasonix: { label: 'Reasonix', color: '#6366F1' },
  kiro: { label: 'Kiro', color: '#8B5CF6' }
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 2l12 12" />
      <path d="M6.6 6.7a2 2 0 0 0 2.7 2.7" />
      <path d="M9.8 4.4A6.3 6.3 0 0 0 8 4.1c-3.2 0-5.6 2.1-6.6 3.9a9.5 9.5 0 0 0 2.3 2.6" />
      <path d="M12.7 10.2A8.8 8.8 0 0 0 14.6 8c-.6-1.1-1.6-2.2-2.9-3" />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.4 8C2.4 6.2 4.8 4.1 8 4.1s5.6 2.1 6.6 3.9c-1 1.8-3.4 3.9-6.6 3.9S2.4 9.8 1.4 8Z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  )
}

/** Solid Portal Tooltip (zero backdrop-blur, 1px hairline, Esc + click-outside close). */
export function SolidPortalTooltip({
  trigger,
  content,
  align = 'left',
  side = 'auto',
  openOnClick = true,
  triggerClassName = 'inline-flex'
}: {
  trigger: ReactNode
  content: ReactNode
  align?: 'left' | 'right'
  side?: 'auto' | 'top'
  openOnClick?: boolean
  triggerClassName?: string
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLSpanElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)

  const updatePos = () => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const tipWidth = 260
    const left =
      align === 'right'
        ? Math.max(8, Math.min(window.innerWidth - tipWidth - 8, rect.right - tipWidth))
        : Math.max(8, Math.min(window.innerWidth - tipWidth - 8, rect.left))
    const spaceBelow = window.innerHeight - rect.bottom
    if (side === 'top' || spaceBelow <= 160) {
      setPos({ bottom: Math.max(8, window.innerHeight - rect.top + 6), left })
      return
    }
    setPos({ top: rect.bottom + 6, left })
  }

  useEscape(() => setOpen(false), open)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || tipRef.current?.contains(target)) return
      setOpen(false)
    }
    const onScroll = () => setOpen(false)
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  return (
    <>
      <span
        ref={triggerRef}
        className={triggerClassName}
        onMouseEnter={() => { updatePos(); setOpen(true) }}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => { updatePos(); setOpen(true) }}
        onBlur={() => setOpen(false)}
        onClick={(event) => {
          if (!openOnClick) {
            setOpen(false)
            return
          }
          event.stopPropagation()
          updatePos()
          setOpen((v) => !v)
        }}
      >
        {trigger}
      </span>
      {open && pos && createPortal(
        <div
          ref={tipRef}
          role="tooltip"
          style={{ ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }), left: pos.left, width: 260 }}
          onClick={(event) => event.stopPropagation()}
          className="fixed z-50 rounded-lg border border-(--as-border-strong) bg-elevated p-2.5 text-[11.5px] leading-[1.45] text-ink shadow-[0_8px_24px_rgba(0,0,0,0.14)]"
        >
          {content}
        </div>,
        document.body
      )}
    </>
  )
}

const primaryBtn = 'inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md bg-(--as-primary-btn-bg) px-3 text-[12px] font-medium whitespace-nowrap text-(--as-primary-btn-fg) transition-opacity duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:opacity-90 disabled:opacity-50'
const ghostBtn = 'inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md border border-hairline bg-elevated px-2.5 text-[12px] whitespace-nowrap text-ink-2 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-50'
const fieldCls = 'h-8 w-full min-w-0 rounded-md border border-hairline bg-surface px-2.5 text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus:border-accent'

function supportBadgeLabel(entry: CapabilityCliMatrixEntry): string {
  switch (entry.support) {
    case 'native': return t('cap.auth.support.native')
    case 'proxied': return t('cap.auth.support.proxied')
    case 'injected': return t('cap.auth.support.injected')
    case 'unsupported': return t('cap.auth.support.unsupported')
  }
}

export interface CapabilityAuthSuccessInfo {
  capabilityId: string
  displayName: string
  sharedCount: number
  wasPending: boolean
}

export interface AuthNotice {
  tone: 'error' | 'info' | 'success'
  message: string
  code?: CapabilityAuthErrorCode
  detail?: string
}

export interface CustomHeaderRow {
  id: string
  key: string
  value: string
}

export interface PendingAllowlistPrompt {
  pendingSessionId: string
  serverHost: string
  supportedCompatNames: OAuthAllowlistCompatName[]
  recommendedClientName: OAuthAllowlistCompatName
}

/**
 * Maps a structured auth error code (or legacy error string) into a localized inline notice.
 * Raw English technical detail is separated into `detail` so it is only shown in Developer Mode.
 */
export function resolveAuthNotice(res: {
  code?: CapabilityAuthErrorCode
  error?: string
  detail?: string
}): AuthNotice {
  const detail = res.detail?.trim() || (res.code && res.error?.trim() ? res.error.trim() : undefined)
  switch (res.code) {
    case 'OAUTH_DCR_UNAVAILABLE':
      return { tone: 'info', message: t('cap.auth.err.dcrUnavailable'), code: res.code, detail }
    case 'OAUTH_DCR_CLIENT_REJECTED':
      return { tone: 'info', message: t('cap.auth.err.dcrClientRejected'), code: res.code, detail }
    case 'OAUTH_DCR_INVALID_REDIRECT':
      return { tone: 'error', message: t('cap.auth.err.dcrInvalidRedirect'), code: res.code, detail }
    case 'OAUTH_DISCOVERY_FAILED':
      return { tone: 'info', message: t('cap.auth.err.discoveryFailed'), code: res.code, detail }
    case 'OAUTH_TIMEOUT':
      return { tone: 'error', message: t('cap.auth.err.timeout'), code: res.code, detail }
    case 'OAUTH_TOKEN_EXCHANGE_FAILED':
      return { tone: 'error', message: t('cap.auth.err.tokenExchangeFailed'), code: res.code, detail }
    case 'OAUTH_CALLBACK_FAILED':
      return { tone: 'error', message: t('cap.auth.err.callbackFailed'), code: res.code, detail }
    case 'AUTH_UNAUTHORIZED':
      return { tone: 'error', message: t('cap.auth.err.unauthorized'), code: res.code, detail }
    case 'AUTH_NOT_REQUIRED':
      return { tone: 'info', message: t('cap.auth.err.notRequired'), code: res.code, detail }
    case 'AUTH_NETWORK_ERROR':
      return { tone: 'error', message: t('cap.auth.err.networkError'), code: res.code, detail }
    case 'OAUTH_CANCELLED':
      return { tone: 'info', message: t('cap.auth.oauthStage.cancelled'), code: res.code, detail }
    default:
      return { tone: 'error', message: res.error?.trim() || t('cap.auth.toastFailed'), code: res.code, detail }
  }
}

/** Whether an OAuth failure should automatically switch the drawer to the manual Token / Header tab. */
export function shouldAutoSwitchToManual(
  code?: CapabilityAuthErrorCode,
  supportsManualTokenFallback?: boolean
): boolean {
  return (
    code === 'OAUTH_DCR_UNAVAILABLE' ||
    code === 'OAUTH_DISCOVERY_FAILED' ||
    Boolean(supportsManualTokenFallback)
  )
}

/** Whether an OAuth failure should stay in OAuth mode and expand the Advanced OAuth options section. */
export function shouldExpandAdvancedOAuth(code?: CapabilityAuthErrorCode): boolean {
  return code === 'OAUTH_DCR_CLIENT_REJECTED' || code === 'OAUTH_DCR_INVALID_REDIRECT'
}

/**
 * Builds a clean, normalized headers record from a Bearer Token input and custom header rows:
 * - Strips CR/LF and outer whitespace
 * - Auto-strips duplicate `Bearer ` prefixes on Authorization
 */
export function buildManualHeadersPayload(
  bearerToken: string,
  customHeaders: Array<{ key: string; value: string }>
): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const row of customHeaders) {
    const key = row.key.replace(/[\r\n]+/gu, '').trim()
    const rawVal = row.value.replace(/[\r\n]+/gu, '').trim()
    if (!key || !rawVal) continue
    if (key.toLowerCase() === 'authorization') {
      const normalized = normalizeAuthorizationHeader(rawVal)
      if (normalized) headers.Authorization = normalized
    } else {
      headers[key] = rawVal
    }
  }
  const cleanToken = normalizeBearerToken(bearerToken)
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`
  }
  return headers
}

/**
 * Executes a primary authorization action from the drawer:
 * - On success: persists pre-selected CLI sharing + enables capability, notifies `onSuccess`,
 *   and auto-closes the drawer when transitioning from `missing`/`expired` (`wasPending`).
 * - On failure/cancellation: keeps the drawer open and surfaces the localized error message.
 */
export async function executeDrawerPrimaryAuth(opts: {
  capabilityId: string
  displayName: string
  wasPending: boolean
  enabled: boolean
  sharedDraft: ProfileKind[]
  applySharedDraft: boolean
  projectDir: string | null
  run: () => Promise<{
    ok: boolean
    cancelled?: boolean
    error?: string
    code?: CapabilityAuthErrorCode
    detail?: string
    supportsManualTokenFallback?: boolean
  }>
  onError: (message: string) => void
  onNotice?: (notice: AuthNotice) => void
  onSuccess?: (info: CapabilityAuthSuccessInfo) => void
  onFallbackToast: () => void
  onClose: () => void
  deps?: {
    setSharedClis?: typeof setCapabilitySharedClis
    setEnabled?: typeof setCapabilityEnabled
  }
}): Promise<boolean> {
  try {
    const res = await opts.run()
    if (!res.ok) {
      if (!res.cancelled && res.code !== 'OAUTH_CANCELLED') {
        const notice = resolveAuthNotice(res)
        if (opts.onNotice) opts.onNotice(notice)
        opts.onError(notice.message)
      }
      return false
    }
    if (opts.applySharedDraft) {
      const applyShare = opts.deps?.setSharedClis ?? setCapabilitySharedClis
      await applyShare(opts.capabilityId, opts.sharedDraft, opts.projectDir).catch(() => {})
    }
    if (!opts.enabled) {
      const enable = opts.deps?.setEnabled ?? setCapabilityEnabled
      await enable(opts.capabilityId, true).catch(() => {})
    }
    if (opts.onSuccess) {
      opts.onSuccess({
        capabilityId: opts.capabilityId,
        displayName: opts.displayName,
        sharedCount: opts.sharedDraft.length,
        wasPending: opts.wasPending
      })
    } else {
      opts.onFallbackToast()
    }
    if (opts.wasPending) opts.onClose()
    return true
  } catch (error) {
    const msg = error instanceof Error ? error.message : t('cap.auth.toastFailed')
    const notice: AuthNotice = { tone: 'error', message: msg }
    if (opts.onNotice) opts.onNotice(notice)
    opts.onError(msg)
    return false
  }
}

/**
 * Toggles a single CLI's sharing switch inside the drawer without closing it.
 */
export async function executeDrawerCliToggle(opts: {
  capabilityId: string
  kind: ProfileKind
  nextOn: boolean
  isAuthorized: boolean
  currentShared: ProfileKind[]
  projectDir: string | null
  onDraftChange: (next: ProfileKind[]) => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
  deps?: { setSharedClis?: typeof setCapabilitySharedClis }
}): Promise<ProfileKind[]> {
  const next = opts.nextOn
    ? [...new Set([...opts.currentShared, opts.kind])]
    : opts.currentShared.filter((c) => c !== opts.kind)
  opts.onDraftChange(next)
  if (opts.isAuthorized) {
    try {
      const applyShare = opts.deps?.setSharedClis ?? setCapabilitySharedClis
      await applyShare(opts.capabilityId, next, opts.projectDir)
      opts.onToast(
        t(opts.nextOn ? 'cap.auth.toastShareOn' : 'cap.auth.toastShareOff', { cli: CLI_SEMANTIC[opts.kind].label }),
        'success'
      )
    } catch {
      opts.onToast(t('cap.saveFailed'), 'error')
    }
  }
  return next
}

/**
 * Confirms a suspended allowlist OAuth session with the user-selected compatible client identity
 * and opens the browser only after explicit confirmation.
 */
export async function executeAllowlistConfirm(opts: {
  capabilityId: string
  displayName: string
  pendingSessionId: string
  clientName: OAuthAllowlistCompatName
  wasPending: boolean
  enabled: boolean
  sharedDraft: ProfileKind[]
  projectDir: string | null
  onClearPending: () => void
  onNotice: (notice: AuthNotice) => void
  onError: (message: string) => void
  onSuccess?: (info: CapabilityAuthSuccessInfo) => void
  onFallbackToast: () => void
  onClose: () => void
  deps?: {
    confirmOAuthAllowlist?: typeof confirmCapabilityOAuthAllowlist
    setSharedClis?: typeof setCapabilitySharedClis
    setEnabled?: typeof setCapabilityEnabled
  }
}): Promise<boolean> {
  const confirmFn = opts.deps?.confirmOAuthAllowlist ?? confirmCapabilityOAuthAllowlist
  return executeDrawerPrimaryAuth({
    capabilityId: opts.capabilityId,
    displayName: opts.displayName,
    wasPending: opts.wasPending,
    enabled: opts.enabled,
    sharedDraft: opts.sharedDraft,
    applySharedDraft: true,
    projectDir: opts.projectDir,
    run: async () => {
      const res = await confirmFn({
        capabilityId: opts.capabilityId,
        pendingSessionId: opts.pendingSessionId,
        clientName: opts.clientName
      })
      opts.onClearPending()
      if (!res.ok && res.code === 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED') {
        return {
          ok: false,
          error: t('cap.auth.allowlist.expired'),
          detail: res.detail
        }
      }
      return {
        ok: res.ok,
        cancelled: res.code === 'OAUTH_CANCELLED' || res.error === 'cancelled',
        error: res.error,
        code: res.code,
        detail: res.detail,
        supportsManualTokenFallback: res.supportsManualTokenFallback
      }
    },
    onNotice: opts.onNotice,
    onError: opts.onError,
    onSuccess: opts.onSuccess,
    onFallbackToast: opts.onFallbackToast,
    onClose: opts.onClose,
    deps: {
      setSharedClis: opts.deps?.setSharedClis,
      setEnabled: opts.deps?.setEnabled
    }
  })
}

/**
 * Cancels a suspended allowlist OAuth session cleanly and releases its loopback server.
 */
export async function executeAllowlistCancel(opts: {
  capabilityId: string
  pendingSessionId: string
  onClear: () => void
  deps?: {
    cancelPendingOAuth?: typeof cancelPendingCapabilityOAuth
  }
}): Promise<void> {
  const cancelFn = opts.deps?.cancelPendingOAuth ?? cancelPendingCapabilityOAuth
  opts.onClear()
  await cancelFn({ capabilityId: opts.capabilityId, pendingSessionId: opts.pendingSessionId }).catch(() => {})
}

let headerRowSeq = 0
function nextHeaderRow(): CustomHeaderRow {
  return { id: `hdr-${++headerRowSeq}`, key: '', value: '' }
}

export function CapabilityAuthPanel({
  item,
  projectDir,
  onClose,
  onAuthSuccess,
  onToast,
  initialMode,
  initialNotice,
  initialShowCustomClient,
  initialPendingAllowlist
}: {
  item: CapabilityItem
  projectDir: string | null
  onClose: () => void
  onAuthSuccess?: (info: CapabilityAuthSuccessInfo) => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
  /** Optional initial mode override (primarily for deterministic testing). */
  initialMode?: 'oauth' | 'manual'
  /** Optional initial notice override (primarily for deterministic testing). */
  initialNotice?: AuthNotice | null
  /** Optional initial advanced OAuth section override (primarily for deterministic testing). */
  initialShowCustomClient?: boolean
  /** Optional initial suspended allowlist prompt (primarily for deterministic testing). */
  initialPendingAllowlist?: PendingAllowlistPrompt | null
}) {
  const auth = item.auth
  const { uiMode } = useSettings()
  const developer = uiMode !== 'simple'
  const progress = useCapabilityOAuthProgress(item.id)
  const [busy, setBusy] = useState(false)
  const [authMode, setAuthMode] = useState<'oauth' | 'manual'>(initialMode ?? 'oauth')
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(initialNotice ?? null)
  const [showTechDetail, setShowTechDetail] = useState(false)
  const [pendingAllowlist, setPendingAllowlist] = useState<PendingAllowlistPrompt | null>(initialPendingAllowlist ?? null)
  const [selectedCompatName, setSelectedCompatName] = useState<OAuthAllowlistCompatName>(() =>
    initialPendingAllowlist?.recommendedClientName ?? initialPendingAllowlist?.supportedCompatNames[0] ?? 'Claude Code'
  )
  const pendingAllowlistRef = useRef<PendingAllowlistPrompt | null>(pendingAllowlist)
  pendingAllowlistRef.current = pendingAllowlist

  // Manual Bearer Token + Custom Headers state (for remote HTTP/SSE MCP)
  const [bearerToken, setBearerToken] = useState('')
  const [showBearer, setShowBearer] = useState(false)
  const [showCustomHeaders, setShowCustomHeaders] = useState(false)
  const [customHeaders, setCustomHeaders] = useState<CustomHeaderRow[]>([])

  // Advanced OAuth options state (client_name, redirect_uri, client_id, client_secret)
  const [showCustomClient, setShowCustomClient] = useState(Boolean(initialShowCustomClient))
  const [customClientName, setCustomClientName] = useState(auth?.oauthClientName ?? '')
  const [customRedirectUri, setCustomRedirectUri] = useState(auth?.oauthRedirectUri ?? '')
  const [customClientId, setCustomClientId] = useState('')
  const [customClientSecret, setCustomClientSecret] = useState('')
  const clientNameInputRef = useRef<HTMLInputElement>(null)

  // Generic API Key / Env field values
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [permDetail, setPermDetail] = useState<string | null>(null)
  const [sharedDraft, setSharedDraft] = useState<ProfileKind[]>(() =>
    (auth?.cliMatrix ?? [])
      .filter((e) => e.support !== 'unsupported' && (e.shareState === 'shared' || e.shareState === 'awaiting-auth' || e.shareState === 'expired'))
      .map((e) => e.kind)
  )

  useEffect(() => {
    const capId = item.id
    setFieldValues({})
    setBearerToken('')
    setShowBearer(false)
    setShowCustomHeaders(false)
    setCustomHeaders([])
    setShowCustomClient(Boolean(initialShowCustomClient))
    setCustomClientName(auth?.oauthClientName ?? '')
    setCustomRedirectUri(auth?.oauthRedirectUri ?? '')
    setCustomClientId('')
    setCustomClientSecret('')
    setPermDetail(null)
    setAuthMode(initialMode ?? 'oauth')
    setAuthNotice(initialNotice ?? null)
    setShowTechDetail(false)
    setPendingAllowlist(initialPendingAllowlist ?? null)
    setSelectedCompatName(
      initialPendingAllowlist?.recommendedClientName ?? initialPendingAllowlist?.supportedCompatNames[0] ?? 'Claude Code'
    )
    setSharedDraft(
      (auth?.cliMatrix ?? [])
        .filter((e) => e.support !== 'unsupported' && (e.shareState === 'shared' || e.shareState === 'awaiting-auth' || e.shareState === 'expired'))
        .map((e) => e.kind)
    )
    return () => {
      const active = pendingAllowlistRef.current
      if (active) {
        pendingAllowlistRef.current = null
        void cancelPendingCapabilityOAuth({ capabilityId: capId, pendingSessionId: active.pendingSessionId }).catch(() => {})
      }
    }
  }, [item.id])

  useEffect(() => {
    if (progress?.capabilityId !== item.id) return
    if (shouldAutoSwitchToManual(progress.code, progress.supportsManualTokenFallback)) {
      setAuthMode('manual')
      if (progress.stage === 'failed') {
        setAuthNotice((prev) => prev ?? resolveAuthNotice({ code: progress.code, error: progress.message, detail: progress.detail }))
      }
      return
    }
    if (shouldExpandAdvancedOAuth(progress.code)) {
      setAuthMode('oauth')
      setShowCustomClient(true)
      if (progress.stage === 'failed') {
        setAuthNotice((prev) => prev ?? resolveAuthNotice({ code: progress.code, error: progress.message, detail: progress.detail }))
      }
      if (progress.code === 'OAUTH_DCR_CLIENT_REJECTED') {
        setTimeout(() => clientNameInputRef.current?.focus(), 0)
      }
    }
  }, [progress, item.id])

  if (!auth) return null

  const isAuthorized = auth.credentialStatus === 'authorized'
  const isExpired = auth.credentialStatus === 'expired'
  const wasPending = auth.credentialStatus === 'missing' || auth.credentialStatus === 'expired'
  const oauthRunning = progress?.capabilityId === item.id && (
    progress.stage === 'discovering' || progress.stage === 'waiting-browser' || progress.stage === 'exchanging'
  )

  // Inline-only error display inside the drawer — never duplicate with global error Toast.
  const handleInlineNotice = (notice: AuthNotice) => {
    setAuthNotice(notice)
    setShowTechDetail(false)
  }
  const handleInlineError = (msg: string) => {
    setAuthNotice((prev) => prev ?? { tone: 'error', message: msg })
    setShowTechDetail(false)
  }

  const handleCancelPendingAllowlist = async () => {
    const active = pendingAllowlistRef.current
    if (!active) return
    pendingAllowlistRef.current = null
    await executeAllowlistCancel({
      capabilityId: item.id,
      pendingSessionId: active.pendingSessionId,
      onClear: () => setPendingAllowlist(null)
    })
  }

  const handleSwitchAuthMode = (nextMode: 'oauth' | 'manual') => {
    if (nextMode === 'manual' && pendingAllowlistRef.current) {
      void handleCancelPendingAllowlist()
    }
    setAuthMode(nextMode)
  }

  const handleOAuth = async () => {
    if (pendingAllowlistRef.current) {
      await handleCancelPendingAllowlist()
    }
    setBusy(true)
    setAuthNotice(null)
    setShowTechDetail(false)
    try {
      const trimmedName = customClientName.trim()
      const trimmedRedirect = customRedirectUri.trim()
      const trimmedClientId = customClientId.trim()
      const trimmedClientSecret = customClientSecret.trim()
      const hasOptions = Boolean(
        trimmedName || trimmedRedirect || trimmedClientId || auth.oauthClientName || auth.oauthRedirectUri
      )
      const options = hasOptions
        ? {
            ...(trimmedName || auth.oauthClientName ? { clientName: trimmedName } : {}),
            ...(trimmedRedirect || auth.oauthRedirectUri ? { redirectUri: trimmedRedirect } : {}),
            ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
            ...(trimmedClientId && trimmedClientSecret ? { clientSecret: trimmedClientSecret } : {})
          }
        : undefined
      await executeDrawerPrimaryAuth({
        capabilityId: item.id,
        displayName: item.displayName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        applySharedDraft: true,
        projectDir,
        run: async () => {
          const res = await startCapabilityOAuth(item.id, projectDir, options)
          if (
            !res.ok &&
            res.code === 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED' &&
            res.pendingSessionId &&
            res.supportedCompatNames?.length
          ) {
            const recommended = res.recommendedClientName ?? res.supportedCompatNames[0]
            setAuthMode('oauth')
            setPendingAllowlist({
              pendingSessionId: res.pendingSessionId,
              serverHost: res.serverHost ?? '',
              supportedCompatNames: res.supportedCompatNames,
              recommendedClientName: recommended
            })
            setSelectedCompatName(recommended)
            return { ok: false, cancelled: true }
          }
          if (!res.ok) {
            if (shouldAutoSwitchToManual(res.code, res.supportsManualTokenFallback)) {
              setAuthMode('manual')
            } else if (shouldExpandAdvancedOAuth(res.code)) {
              setAuthMode('oauth')
              setShowCustomClient(true)
              if (res.code === 'OAUTH_DCR_CLIENT_REJECTED') {
                setTimeout(() => clientNameInputRef.current?.focus(), 0)
              }
            }
          }
          return {
            ok: res.ok,
            cancelled: res.code === 'OAUTH_CANCELLED' || res.error === 'cancelled',
            error: res.error,
            code: res.code,
            detail: res.detail,
            supportsManualTokenFallback: res.supportsManualTokenFallback
          }
        },
        onNotice: handleInlineNotice,
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t('cap.auth.toastAuthorized'), 'success'),
        onClose
      })
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmAllowlist = async () => {
    const active = pendingAllowlistRef.current
    if (!active) return
    setBusy(true)
    setAuthNotice(null)
    setShowTechDetail(false)
    try {
      await executeAllowlistConfirm({
        capabilityId: item.id,
        displayName: item.displayName,
        pendingSessionId: active.pendingSessionId,
        clientName: selectedCompatName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        projectDir,
        onClearPending: () => {
          pendingAllowlistRef.current = null
          setPendingAllowlist(null)
        },
        onNotice: handleInlineNotice,
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t('cap.auth.toastAuthorized'), 'success'),
        onClose
      })
    } finally {
      setBusy(false)
    }
  }

  const handleSaveManual = async (testConnection: boolean) => {
    const headers = buildManualHeadersPayload(bearerToken, customHeaders)
    if (!Object.keys(headers).length) return
    setBusy(true)
    setAuthNotice(null)
    setShowTechDetail(false)
    try {
      let savedAndTestFailed = false
      const ok = await executeDrawerPrimaryAuth({
        capabilityId: item.id,
        displayName: item.displayName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        applySharedDraft: false,
        projectDir,
        run: async () => {
          const res = await saveCapabilityAuthSecrets(
            item.id,
            { capabilityId: item.id, headers, sharedClis: sharedDraft, testConnection },
            projectDir
          )
          if (testConnection && res?.testResult && !res.testResult.ok) {
            savedAndTestFailed = true
            return {
              ok: false,
              code: res.testResult.code,
              detail: res.testResult.detail
            }
          }
          return { ok: true }
        },
        onNotice: handleInlineNotice,
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t(testConnection ? 'cap.auth.testOk' : 'cap.auth.toastSaved'), 'success'),
        onClose
      })
      if (ok || savedAndTestFailed) {
        setBearerToken('')
        setCustomHeaders([])
      }
    } finally {
      setBusy(false)
    }
  }

  const handleSaveSecrets = async () => {
    const env: Record<string, string> = {}
    const headers: Record<string, string> = {}
    for (const spec of auth.fields ?? []) {
      const val = (fieldValues[spec.key] ?? '').trim()
      if (!val) continue
      if (spec.target === 'header') headers[spec.key] = val
      else env[spec.key] = val
    }
    if (!Object.keys(env).length && !Object.keys(headers).length) return
    setBusy(true)
    setAuthNotice(null)
    try {
      const ok = await executeDrawerPrimaryAuth({
        capabilityId: item.id,
        displayName: item.displayName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        applySharedDraft: false,
        projectDir,
        run: async () => {
          await saveCapabilityAuthSecrets(item.id, { capabilityId: item.id, env, headers, sharedClis: sharedDraft }, projectDir)
          return { ok: true }
        },
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t('cap.auth.toastSaved'), 'success'),
        onClose
      })
      if (ok) setFieldValues({})
    } finally {
      setBusy(false)
    }
  }

  const handleTrustScript = async () => {
    setBusy(true)
    setAuthNotice(null)
    try {
      await executeDrawerPrimaryAuth({
        capabilityId: item.id,
        displayName: item.displayName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        applySharedDraft: true,
        projectDir,
        run: async () => {
          await trustCapabilityScript(item.id, projectDir)
          return { ok: true }
        },
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t('cap.auth.toastTrusted'), 'success'),
        onClose
      })
    } finally {
      setBusy(false)
    }
  }

  const handleCheckPermission = async () => {
    setBusy(true)
    setAuthNotice(null)
    try {
      await executeDrawerPrimaryAuth({
        capabilityId: item.id,
        displayName: item.displayName,
        wasPending,
        enabled: item.enabled,
        sharedDraft,
        applySharedDraft: true,
        projectDir,
        run: async () => {
          const res = await checkCapabilityPermission(item.id, projectDir)
          setPermDetail(res.detail)
          return res.granted ? { ok: true } : { ok: false, error: t('cap.auth.toastPermMissing') }
        },
        onError: handleInlineError,
        onSuccess: onAuthSuccess,
        onFallbackToast: () => onToast(t('cap.auth.toastPermOk'), 'success'),
        onClose
      })
    } finally {
      setBusy(false)
    }
  }

  const handleToggleCli = async (kind: ProfileKind, nextOn: boolean) => {
    const currentShared = isAuthorized
      ? auth.cliMatrix.filter((e) => e.shareState === 'shared').map((e) => e.kind)
      : sharedDraft
    await executeDrawerCliToggle({
      capabilityId: item.id,
      kind,
      nextOn,
      isAuthorized,
      currentShared,
      projectDir,
      onDraftChange: setSharedDraft,
      onToast
    })
  }

  const handleRevoke = async () => {
    setBusy(true)
    setAuthNotice(null)
    try {
      await revokeCapabilityAuth(item.id)
      onToast(t('cap.auth.toastRevoked'), 'info')
    } catch {
      handleInlineError(t('cap.saveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const hasAnySecretInput = (auth.fields ?? []).some((f) => Boolean(fieldValues[f.key]?.trim()))
  const hasAnyManualInput =
    Boolean(normalizeBearerToken(bearerToken)) ||
    customHeaders.some((r) => Boolean(r.key.trim() && r.value.trim()))
  const bearerConfigured = Boolean(
    (auth.fields ?? []).some((f) => f.key.toLowerCase() === 'authorization' && f.hasValue)
  )

  const noticeClass =
    authNotice?.tone === 'info'
      ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/14 dark:text-amber-300'
      : authNotice?.tone === 'success'
        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/14 dark:text-emerald-300'
        : 'border-red-500/30 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:bg-red-500/14 dark:text-red-300'

  return (
    <div data-capability-auth-panel className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <p className="border-b border-hairline px-5 py-2.5 text-[11.5px] leading-relaxed text-ink-3">
        {t('cap.auth.subtitle')}
      </p>
      {/* Section 1: One-Time Authorization */}
      <section className="space-y-3 border-b border-hairline px-5 py-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[12px] font-semibold text-ink">{t('cap.auth.sec1Title')}</h3>
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
            isAuthorized
              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
              : isExpired
                ? 'bg-red-500/12 text-red-700 dark:text-red-400'
                : 'bg-amber-500/12 text-amber-700 dark:text-amber-400'
          }`}>
            {isAuthorized ? t('cap.auth.status.authorized') : isExpired ? t('cap.auth.status.expired') : t('cap.auth.status.missing')}
          </span>
        </div>

        {auth.accountLabel && (
          <p className="text-[12px] text-ink-2">
            {t('cap.auth.account')}: <span className="font-medium text-ink">{auth.accountLabel}</span>
          </p>
        )}

        {/* Dual-mode pure-solid segmented switch for remote HTTP/SSE MCP */}
        {auth.method === 'oauth' && (
          <div
            role="tablist"
            data-auth-mode-switch
            className="inline-flex rounded-md border border-hairline bg-surface p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'oauth'}
              data-auth-mode-btn="oauth"
              onClick={() => handleSwitchAuthMode('oauth')}
              className={`h-6.5 rounded-[5px] px-2.5 text-[11.5px] transition-colors duration-[160ms] ${
                authMode === 'oauth'
                  ? 'bg-elevated font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                  : 'text-ink-2 hover:text-ink'
              }`}
            >
              {t('cap.auth.mode.oauth')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'manual'}
              data-auth-mode-btn="manual"
              onClick={() => handleSwitchAuthMode('manual')}
              className={`h-6.5 rounded-[5px] px-2.5 text-[11.5px] transition-colors duration-[160ms] ${
                authMode === 'manual'
                  ? 'bg-elevated font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                  : 'text-ink-2 hover:text-ink'
              }`}
            >
              {t('cap.auth.mode.manual')}
            </button>
          </div>
        )}

        {/* Strictly inline notice/error inside the drawer (never duplicated as a global error Toast) */}
        {authNotice && (
          <div
            role={authNotice.tone === 'error' ? 'alert' : 'status'}
            data-auth-drawer-error
            data-auth-notice-tone={authNotice.tone}
            className={`space-y-1.5 rounded-md border px-3 py-2 text-[11.5px] leading-[1.45] ${noticeClass}`}
          >
            <p>{authNotice.message}</p>
            {developer && authNotice.detail && (
              <div>
                <button
                  type="button"
                  data-auth-tech-detail-toggle
                  onClick={() => setShowTechDetail((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium opacity-80 hover:opacity-100"
                >
                  {showTechDetail ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
                  {t('cap.auth.techDetailToggle')}
                </button>
                {showTechDetail && (
                  <pre
                    data-auth-tech-detail
                    className="mt-1.5 max-h-28 overflow-auto rounded border border-hairline bg-surface p-2 font-mono text-[10.5px] leading-[1.45] whitespace-pre-wrap break-all text-ink-2 select-text"
                  >
                    {authNotice.code ? `[${authNotice.code}] ${authNotice.detail}` : authNotice.detail}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        {/* OAuth 2.1 + PKCE mode */}
        {auth.method === 'oauth' && authMode === 'oauth' && (
          <div data-auth-panel-mode="oauth" className="space-y-3">
            <p className="text-[12px] leading-relaxed text-ink-2">
              {t('cap.auth.oauthIntro')}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={primaryBtn}
                disabled={busy || oauthRunning}
                onClick={() => void handleOAuth()}
              >
                {oauthRunning ? <Spinner size={11} /> : <IconExternal size={12} />}
                {t(isAuthorized ? 'cap.auth.reauthorizeBrowser' : 'cap.auth.authorizeBrowser')}
              </button>
              {oauthRunning && (
                <button
                  type="button"
                  className={ghostBtn}
                  onClick={() => void cancelCapabilityOAuth(item.id)}
                >
                  {t('common.cancel')}
                </button>
              )}
              {isAuthorized && (
                <button
                  type="button"
                  className={`${ghostBtn} hover:text-danger`}
                  disabled={busy}
                  onClick={() => void handleRevoke()}
                >
                  {t('cap.auth.revoke')}
                </button>
              )}
            </div>

            {oauthRunning && progress && (
              <div className="rounded-md border border-hairline bg-surface px-3 py-2 text-[11.5px] text-ink-2">
                <div className="flex items-center gap-2">
                  <Spinner size={11} />
                  <span>{t(`cap.auth.oauthStage.${progress.stage}` as Parameters<typeof t>[0])}</span>
                </div>
              </div>
            )}

            {pendingAllowlist && (
              <div
                data-allowlist-confirm-card
                className="space-y-2.5 rounded-lg border border-hairline bg-surface p-3"
              >
                <div className="space-y-1">
                  <div className="text-[12px] font-semibold text-ink">{t('cap.auth.allowlist.title')}</div>
                  <p className="text-[11.5px] leading-[1.45] text-ink-2">
                    {t('cap.auth.allowlist.reason', { host: pendingAllowlist.serverHost })}
                  </p>
                </div>
                <div
                  role="radiogroup"
                  aria-label={t('cap.auth.allowlist.identityLabel')}
                  data-allowlist-compat-switch
                  className="inline-flex rounded-md border border-hairline bg-elevated p-0.5"
                >
                  {pendingAllowlist.supportedCompatNames.map((name) => {
                    const active = selectedCompatName === name
                    return (
                      <button
                        key={name}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-allowlist-compat-btn={name}
                        onClick={() => setSelectedCompatName(name)}
                        className={`h-6.5 rounded-[5px] px-2.5 text-[11.5px] transition-colors duration-[160ms] ${
                          active
                            ? 'bg-(--as-primary-btn-bg) font-medium text-(--as-primary-btn-fg)'
                            : 'text-ink-2 hover:text-ink'
                        }`}
                      >
                        {name}
                      </button>
                    )
                  })}
                </div>
                <p data-allowlist-browser-notice className="text-[11.5px] leading-[1.45] text-ink-3">
                  {t('cap.auth.allowlist.browserNotice', { name: selectedCompatName })}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                  <button
                    type="button"
                    data-allowlist-cancel-btn
                    className={ghostBtn}
                    disabled={busy}
                    onClick={() => void handleCancelPendingAllowlist()}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    data-allowlist-confirm-btn
                    className={primaryBtn}
                    disabled={busy}
                    onClick={() => void handleConfirmAllowlist()}
                  >
                    {busy ? <Spinner size={11} /> : <IconExternal size={12} />}
                    {t('cap.auth.allowlist.confirmOpen')}
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible Advanced OAuth Options (client_name, redirect_uri, or custom client_id) */}
            <div className="pt-0.5">
              <button
                type="button"
                data-custom-client-toggle
                onClick={() => setShowCustomClient((v) => !v)}
                className="inline-flex items-center gap-1 text-[11.5px] text-ink-2 hover:text-ink"
              >
                {showCustomClient ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                {t('cap.auth.customClientToggle')}
              </button>
              {showCustomClient && (
                <div className="mt-2.5 space-y-2.5 border-t border-hairline pt-2.5">
                  <label className="block space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-2">{t('cap.auth.clientNameLabel')}</span>
                    <input
                      ref={clientNameInputRef}
                      type="text"
                      data-custom-client-name
                      className={`${fieldCls} font-mono`}
                      value={customClientName}
                      placeholder="AgentSwitch"
                      onChange={(e) => setCustomClientName(e.target.value)}
                    />
                    <p className="text-[11px] leading-relaxed text-ink-3">{t('cap.auth.clientNameHint')}</p>
                  </label>
                  <label className="block space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-2">{t('cap.auth.redirectUriLabel')}</span>
                    <input
                      type="text"
                      data-custom-redirect-uri
                      className={`${fieldCls} font-mono`}
                      value={customRedirectUri}
                      placeholder={t('cap.auth.redirectUriPlaceholder')}
                      onChange={(e) => setCustomRedirectUri(e.target.value)}
                    />
                  </label>
                  <p className="border-t border-hairline pt-2 text-[11px] leading-relaxed text-ink-3">{t('cap.auth.customClientHint')}</p>
                  <label className="block space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-2">{t('cap.auth.clientIdLabel')}</span>
                    <input
                      type="text"
                      data-custom-client-id
                      className={`${fieldCls} font-mono`}
                      value={customClientId}
                      placeholder={t('cap.auth.clientIdPlaceholder')}
                      onChange={(e) => setCustomClientId(e.target.value)}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-2">{t('cap.auth.clientSecretLabel')}</span>
                    <input
                      type="password"
                      data-custom-client-secret
                      className={`${fieldCls} font-mono`}
                      value={customClientSecret}
                      placeholder={t('cap.auth.clientSecretPlaceholder')}
                      onChange={(e) => setCustomClientSecret(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Manual Bearer Token / Custom Headers mode */}
        {auth.method === 'oauth' && authMode === 'manual' && (
          <div data-auth-panel-mode="manual" className="space-y-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11.5px] font-medium text-ink-2">
                <label htmlFor={`bearer-${item.id}`}>{t('cap.auth.bearerLabel')}</label>
                {bearerConfigured && (
                  <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">{t('cap.auth.configured')}</span>
                )}
              </div>
              <div className="relative flex items-center">
                <input
                  id={`bearer-${item.id}`}
                  type={showBearer ? 'text' : 'password'}
                  data-manual-bearer-input
                  autoComplete="off"
                  spellCheck={false}
                  className={`${fieldCls} pr-9 font-mono`}
                  value={bearerToken}
                  placeholder={bearerConfigured ? '••••••••' : t('cap.auth.bearerPlaceholder')}
                  onChange={(e) => setBearerToken(e.target.value)}
                />
                <span className="absolute right-1.5 flex items-center">
                  <SolidPortalTooltip
                    align="right"
                    content={t(showBearer ? 'cap.auth.hideSecret' : 'cap.auth.showSecret')}
                    trigger={
                      <button
                        type="button"
                        data-bearer-eye-toggle
                        aria-label={t(showBearer ? 'cap.auth.hideSecret' : 'cap.auth.showSecret')}
                        onClick={() => setShowBearer((v) => !v)}
                        className="inline-flex size-6 items-center justify-center rounded text-ink-3 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
                      >
                        <EyeIcon visible={showBearer} />
                      </button>
                    }
                  />
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-ink-3">{t('cap.auth.bearerHint')}</p>
            </div>

            {/* Collapsible Custom Headers */}
            <div>
              <button
                type="button"
                data-custom-headers-toggle
                onClick={() => {
                  setShowCustomHeaders((v) => {
                    const next = !v
                    if (next && customHeaders.length === 0) setCustomHeaders([nextHeaderRow()])
                    return next
                  })
                }}
                className="inline-flex items-center gap-1 text-[11.5px] text-ink-2 hover:text-ink"
              >
                {showCustomHeaders ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                {t('cap.auth.customHeadersToggle')}
              </button>
              {showCustomHeaders && (
                <div className="mt-2 space-y-2 border-t border-hairline pt-2">
                  {customHeaders.map((row) => (
                    <div key={row.id} data-custom-header-row className="flex items-center gap-1.5">
                      <input
                        type="text"
                        className={`${fieldCls} w-[42%] shrink-0 font-mono text-[12px]`}
                        value={row.key}
                        placeholder={t('cap.auth.headerNamePlaceholder')}
                        onChange={(e) =>
                          setCustomHeaders((prev) => prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))
                        }
                      />
                      <input
                        type="password"
                        autoComplete="off"
                        className={`${fieldCls} flex-1 font-mono text-[12px]`}
                        value={row.value}
                        placeholder={t('cap.auth.headerValuePlaceholder')}
                        onChange={(e) =>
                          setCustomHeaders((prev) => prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)))
                        }
                      />
                      <SolidPortalTooltip
                        align="right"
                        content={t('cap.auth.removeHeaderRow')}
                        trigger={
                          <button
                            type="button"
                            aria-label={t('cap.auth.removeHeaderRow')}
                            onClick={() => setCustomHeaders((prev) => prev.filter((r) => r.id !== row.id))}
                            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-elevated text-ink-3 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
                          >
                            <IconX size={12} />
                          </button>
                        }
                      />
                    </div>
                  ))}
                  <button
                    type="button"
                    data-add-header-row
                    onClick={() => setCustomHeaders((prev) => [...prev, nextHeaderRow()])}
                    className="inline-flex items-center gap-1 text-[11.5px] text-ink-2 hover:text-ink"
                  >
                    <IconPlus size={12} />
                    {t('cap.auth.addHeaderRow')}
                  </button>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                data-manual-save-btn
                className={primaryBtn}
                disabled={busy || !hasAnyManualInput}
                onClick={() => void handleSaveManual(false)}
              >
                {busy && <Spinner size={11} />}
                {t('cap.auth.saveAndShare')}
              </button>
              <button
                type="button"
                data-manual-save-test-btn
                className={ghostBtn}
                disabled={busy || !hasAnyManualInput}
                onClick={() => void handleSaveManual(true)}
              >
                {busy && <Spinner size={11} />}
                {t('cap.auth.saveAndTest')}
              </button>
              {isAuthorized && (
                <button
                  type="button"
                  className={`${ghostBtn} hover:text-danger`}
                  disabled={busy}
                  onClick={() => void handleRevoke()}
                >
                  {t('cap.auth.revoke')}
                </button>
              )}
            </div>
          </div>
        )}

        {/* API Key / Env / Header */}
        {auth.method === 'api-key' && (
          <div className="space-y-3">
            <p className="text-[12px] leading-relaxed text-ink-2">{t('cap.auth.apiKeyIntro')}</p>
            <div className="space-y-2.5">
              {(auth.fields ?? []).map((spec) => (
                <label key={spec.key} className="block space-y-1">
                  <span className="flex items-center justify-between text-[11.5px] font-medium text-ink-2">
                    <span className="font-mono">{spec.label}</span>
                    {spec.hasValue && (
                      <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">{t('cap.auth.configured')}</span>
                    )}
                  </span>
                  <input
                    type={spec.secret ? 'password' : 'text'}
                    className={`${fieldCls} font-mono`}
                    value={fieldValues[spec.key] ?? ''}
                    placeholder={spec.hasValue ? '••••••••' : spec.placeholder}
                    onChange={(event) => setFieldValues((prev) => ({ ...prev, [spec.key]: event.target.value }))}
                  />
                </label>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={primaryBtn}
                disabled={busy || !hasAnySecretInput}
                onClick={() => void handleSaveSecrets()}
              >
                {busy && <Spinner size={11} />}
                {t('cap.auth.saveAndShare')}
              </button>
              {isAuthorized && (
                <button
                  type="button"
                  className={`${ghostBtn} hover:text-danger`}
                  disabled={busy}
                  onClick={() => void handleRevoke()}
                >
                  {t('cap.auth.revoke')}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Local Script Trust */}
        {auth.method === 'script-trust' && (
          <div className="space-y-3">
            <p className="text-[12px] leading-relaxed text-ink-2">
              {t(isExpired ? 'cap.auth.scriptChanged' : 'cap.auth.scriptIntro')}
            </p>
            {auth.scriptPaths && auth.scriptPaths.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-ink-3">{t('cap.auth.scriptFiles')}</div>
                <ul className="space-y-1 rounded-md border border-hairline bg-surface p-2">
                  {auth.scriptPaths.map((p) => (
                    <li key={p} className="font-mono text-[11px] leading-[1.45] break-all text-ink-2 select-text">
                      {p}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {auth.scriptSha256 && (
              <div className="rounded-md border border-hairline bg-surface px-2.5 py-1.5 font-mono text-[11px] text-ink-2 tabular-nums">
                SHA-256: {auth.scriptSha256.slice(0, 24)}…
              </div>
            )}
            {auth.scriptPreview && (
              <pre className="max-h-36 overflow-auto rounded-md border border-hairline bg-surface p-2.5 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-all text-ink-2 select-text">
                {auth.scriptPreview}
              </pre>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={primaryBtn}
                disabled={busy}
                onClick={() => void handleTrustScript()}
              >
                {busy && <Spinner size={11} />}
                {t(isExpired ? 'cap.auth.retrustScript' : 'cap.auth.trustScript')}
              </button>
              {isAuthorized && (
                <button
                  type="button"
                  className={`${ghostBtn} hover:text-danger`}
                  disabled={busy}
                  onClick={() => void handleRevoke()}
                >
                  {t('cap.auth.revoke')}
                </button>
              )}
            </div>
          </div>
        )}

        {/* macOS System Permission */}
        {auth.method === 'system-permission' && auth.systemPermissionTarget && (
          <div className="space-y-3">
            <p className="text-[12px] leading-relaxed text-ink-2">{t('cap.auth.sysPermIntro')}</p>
            {permDetail && (
              <p className="rounded-md border border-hairline bg-surface px-2.5 py-1.5 text-[11.5px] text-ink-2">{permDetail}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={primaryBtn}
                disabled={busy}
                onClick={() => void handleCheckPermission()}
              >
                {busy && <Spinner size={11} />}
                {t('cap.auth.checkPermission')}
              </button>
              <button
                type="button"
                className={ghostBtn}
                onClick={() => void openCapabilityPermissionSettings(auth.systemPermissionTarget!)}
              >
                <IconExternal size={12} />
                {t('cap.auth.openSystemSettings')}
              </button>
            </div>
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-ink-3">{t('cap.auth.vaultPrivacyNote')}</p>
      </section>

      {/* Section 2: Cross-CLI Sharing Matrix */}
      <section className="space-y-3 px-5 py-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[12px] font-semibold text-ink">{t('cap.auth.sec2Title')}</h3>
          <span className="text-[11.5px] text-ink-3 tabular-nums">
            {t('cap.auth.sharedRatio', { shared: auth.sharedCount, supported: auth.supportedCount })}
          </span>
        </div>
        <p className="text-[11.5px] leading-relaxed text-ink-3">{t('cap.auth.sec2Hint')}</p>

        <div className="divide-y divide-hairline rounded-lg border border-hairline bg-surface">
          {auth.cliMatrix.map((entry) => {
            const meta = CLI_SEMANTIC[entry.kind]
            const unsupported = entry.support === 'unsupported'
            const checked = isAuthorized
              ? entry.shareState === 'shared'
              : !unsupported && sharedDraft.includes(entry.kind)

            return (
              <div
                key={entry.kind}
                className={`flex items-center gap-3 px-3 py-2.5 ${unsupported ? 'opacity-60' : ''}`}
              >
                <span
                  aria-hidden
                  className="size-[5px] shrink-0 rounded-full"
                  style={{ backgroundColor: unsupported ? 'var(--as-ink-3)' : meta.color }}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[12.5px] font-medium text-ink">{meta.label}</span>
                    <span className="rounded bg-fill px-1.5 py-0.5 text-[10.5px] leading-none text-ink-2">
                      {supportBadgeLabel(entry)}
                    </span>
                  </div>
                  {unsupported && entry.unsupportedReason && (
                    <p className="mt-0.5 text-[11px] text-ink-3">{entry.unsupportedReason}</p>
                  )}
                </div>
                <Switch
                  size="sm"
                  on={checked}
                  disabled={unsupported}
                  label={`${meta.label} ${t('cap.auth.shareToggle')}`}
                  onChange={(next) => void handleToggleCli(entry.kind, next)}
                />
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
