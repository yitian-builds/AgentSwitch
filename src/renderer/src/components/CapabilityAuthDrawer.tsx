import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CapabilityCliMatrixEntry, CapabilityItem } from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { useEscape } from '../lib/escStack'
import {
  cancelCapabilityOAuth,
  checkCapabilityPermission,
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
import { Switch } from './common'
import { IconExternal, IconX, Spinner } from './icons'

/** 5-engine semantic colors (strictly 5px micro-dots and lightweight pills; never large fills). */
export const CLI_SEMANTIC: Record<ProfileKind, { label: string; color: string }> = {
  claude: { label: 'Claude', color: '#D97757' },
  codex: { label: 'Codex', color: '#10B981' },
  gemini: { label: 'Gemini', color: '#3B82F6' },
  reasonix: { label: 'Reasonix', color: '#6366F1' },
  kiro: { label: 'Kiro', color: '#8B5CF6' }
}

/** Solid Portal Tooltip (zero backdrop-blur, 1px hairline, Esc + click-outside close). */
export function SolidPortalTooltip({
  trigger,
  content,
  align = 'left'
}: {
  trigger: ReactNode
  content: ReactNode
  align?: 'left' | 'right'
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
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
    const top = spaceBelow > 160 ? rect.bottom + 6 : Math.max(8, rect.top - 120)
    setPos({ top, left })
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
        className="inline-flex"
        onMouseEnter={() => { updatePos(); setOpen(true) }}
        onMouseLeave={() => setOpen(false)}
        onClick={(event) => {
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
          style={{ top: pos.top, left: pos.left, width: 260 }}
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

export function CapabilityAuthDrawer({
  item,
  projectDir,
  onClose,
  onToast
}: {
  item: CapabilityItem
  projectDir: string | null
  onClose: () => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
}) {
  const auth = item.auth
  const progress = useCapabilityOAuthProgress(item.id)
  const [busy, setBusy] = useState(false)
  const [showManualFallback, setShowManualFallback] = useState(false)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [permDetail, setPermDetail] = useState<string | null>(null)
  const [sharedDraft, setSharedDraft] = useState<ProfileKind[]>(() =>
    (auth?.cliMatrix ?? []).filter((e) => e.support !== 'unsupported' && (e.shareState === 'shared' || e.shareState === 'awaiting-auth')).map((e) => e.kind)
  )

  useEscape(onClose, true, onClose)

  useEffect(() => {
    setFieldValues({})
    setShowManualFallback(false)
    setPermDetail(null)
    setSharedDraft(
      (auth?.cliMatrix ?? [])
        .filter((e) => e.support !== 'unsupported' && (e.shareState === 'shared' || e.shareState === 'awaiting-auth' || e.shareState === 'expired'))
        .map((e) => e.kind)
    )
  }, [item.id])

  useEffect(() => {
    if (progress?.capabilityId === item.id && progress.supportsManualTokenFallback) {
      setShowManualFallback(true)
    }
  }, [progress, item.id])

  if (!auth) return null

  const isAuthorized = auth.credentialStatus === 'authorized'
  const isExpired = auth.credentialStatus === 'expired'
  const oauthRunning = progress?.capabilityId === item.id && (
    progress.stage === 'discovering' || progress.stage === 'waiting-browser' || progress.stage === 'exchanging'
  )

  const handleOAuth = async () => {
    setBusy(true)
    try {
      const res = await startCapabilityOAuth(item.id, projectDir)
      if (res.ok) {
        if (!item.enabled) await setCapabilityEnabled(item.id, true).catch(() => {})
        onToast(t('cap.auth.toastAuthorized'), 'success')
      } else if (res.error !== 'cancelled') {
        if (res.supportsManualTokenFallback) setShowManualFallback(true)
        onToast(res.error || t('cap.auth.toastFailed'), 'error')
      }
    } catch (error) {
      onToast(error instanceof Error ? error.message : t('cap.auth.toastFailed'), 'error')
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
    try {
      await saveCapabilityAuthSecrets(item.id, { capabilityId: item.id, env, headers, sharedClis: sharedDraft }, projectDir)
      if (!item.enabled) await setCapabilityEnabled(item.id, true).catch(() => {})
      setFieldValues({})
      onToast(t('cap.auth.toastSaved'), 'success')
    } catch {
      onToast(t('cap.auth.toastFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleTrustScript = async () => {
    setBusy(true)
    try {
      await trustCapabilityScript(item.id, projectDir)
      if (!item.enabled) await setCapabilityEnabled(item.id, true).catch(() => {})
      onToast(t('cap.auth.toastTrusted'), 'success')
    } catch {
      onToast(t('cap.auth.toastFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleCheckPermission = async () => {
    setBusy(true)
    try {
      const res = await checkCapabilityPermission(item.id, projectDir)
      setPermDetail(res.detail)
      if (res.granted) {
        if (!item.enabled) await setCapabilityEnabled(item.id, true).catch(() => {})
        onToast(t('cap.auth.toastPermOk'), 'success')
      } else {
        onToast(t('cap.auth.toastPermMissing'), 'error')
      }
    } catch {
      onToast(t('cap.auth.toastFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleToggleCli = async (kind: ProfileKind, nextOn: boolean) => {
    const current = isAuthorized
      ? auth.cliMatrix.filter((e) => e.shareState === 'shared').map((e) => e.kind)
      : sharedDraft
    const next = nextOn
      ? [...new Set([...current, kind])]
      : current.filter((c) => c !== kind)
    setSharedDraft(next)
    if (isAuthorized) {
      try {
        await setCapabilitySharedClis(item.id, next, projectDir)
        onToast(
          t(nextOn ? 'cap.auth.toastShareOn' : 'cap.auth.toastShareOff', { cli: CLI_SEMANTIC[kind].label }),
          'success'
        )
      } catch {
        onToast(t('cap.saveFailed'), 'error')
      }
    }
  }

  const handleRevoke = async () => {
    setBusy(true)
    try {
      await revokeCapabilityAuth(item.id)
      onToast(t('cap.auth.toastRevoked'), 'info')
    } catch {
      onToast(t('cap.saveFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const hasAnySecretInput = (auth.fields ?? []).some((f) => Boolean(fieldValues[f.key]?.trim()))

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/25"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <aside
        role="dialog"
        aria-label={t('cap.auth.drawerTitle', { name: item.displayName })}
        data-capability-auth-drawer
        className="flex h-full w-[440px] max-w-[92vw] flex-col border-l border-(--as-border-strong) bg-elevated shadow-[0_16px_48px_rgba(0,0,0,0.18)]"
      >
        <header className="flex min-h-[52px] shrink-0 items-center gap-2.5 border-b border-hairline px-5 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[14px] font-semibold text-ink">
              {item.displayName}
            </h2>
            <p className="text-[11.5px] text-ink-3">
              {t('cap.auth.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="grid size-7 shrink-0 place-items-center rounded-md text-ink-2 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink"
          >
            <IconX size={15} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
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

            {/* OAuth 2.1 + PKCE */}
            {auth.method === 'oauth' && (
              <div className="space-y-3">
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

                {progress && progress.capabilityId === item.id && (
                  <div className="rounded-md border border-hairline bg-surface px-3 py-2 text-[11.5px] text-ink-2">
                    <div className="flex items-center gap-2">
                      {oauthRunning && <Spinner size={11} />}
                      <span>{t(`cap.auth.oauthStage.${progress.stage}` as Parameters<typeof t>[0])}</span>
                    </div>
                    {progress.message && (
                      <p className="mt-1 text-[11px] text-ink-3">{progress.message}</p>
                    )}
                  </div>
                )}

                {auth.supportsManualTokenFallback && (
                  <div className="pt-1">
                    <button
                      type="button"
                      className="text-[11.5px] text-accent underline-offset-2 hover:underline"
                      onClick={() => setShowManualFallback((v) => !v)}
                    >
                      {t(showManualFallback ? 'cap.auth.hideManualFallback' : 'cap.auth.showManualFallback')}
                    </button>
                    {showManualFallback && (
                      <div className="mt-2.5 space-y-2.5 rounded-lg border border-hairline bg-surface p-3">
                        {(auth.fields ?? []).map((spec) => (
                          <label key={spec.key} className="block space-y-1">
                            <span className="flex items-center justify-between text-[11.5px] font-medium text-ink-2">
                              <span>{spec.label}</span>
                              {spec.hasValue && <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">{t('cap.auth.configured')}</span>}
                            </span>
                            <input
                              type={spec.secret ? 'password' : 'text'}
                              className={`${fieldCls} font-mono`}
                              value={fieldValues[spec.key] ?? ''}
                              placeholder={spec.hasValue ? '•••••••• (unchanged)' : spec.placeholder}
                              onChange={(event) => setFieldValues((prev) => ({ ...prev, [spec.key]: event.target.value }))}
                            />
                          </label>
                        ))}
                        <button
                          type="button"
                          className={primaryBtn}
                          disabled={busy || !hasAnySecretInput}
                          onClick={() => void handleSaveSecrets()}
                        >
                          {busy && <Spinner size={11} />}
                          {t('cap.auth.saveAndShare')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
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
      </aside>
    </div>
  )
}
