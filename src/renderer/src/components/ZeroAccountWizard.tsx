import { useState } from 'react'
import { KINDS, type ProfileKind } from '@shared/types'
import { isCliInstallActiveStage } from '@shared/cliInstall'
import { canUseOAuthLogin } from '@shared/providerCapabilities'
import { KIND_META, btnGhost, btnRowPrimary } from '../lib/ui'
import { useAppActions, useAppData } from '../state/AppContext'
import { t } from '../state/i18n'
import { CliInstallPanel } from './CliInstallPanel'
import { KindAvatar } from './common'
import { IconArrowRight, Spinner } from './icons'

const SELECTION_KEY = 'agentswitch.onboarding.assistant'

const assistantName = (kind: ProfileKind) => kind === 'reasonix' ? 'DeepSeek' : KIND_META[kind].name

export function ZeroAccountWizard() {
  const { profiles, kindState, cliInstallStates } = useAppData()
  const { install, cancelInstall, dismissInstallState, openSettings, openLogin, openAddAccount } = useAppActions()
  const [selected, setSelected] = useState(() => KINDS.find((kind) => kind === localStorage.getItem(SELECTION_KEY)) ?? null)
  const select = (kind: ProfileKind | null) => {
    if (kind) localStorage.setItem(SELECTION_KEY, kind)
    else localStorage.removeItem(SELECTION_KEY)
    setSelected(kind)
  }

  const state = selected ? cliInstallStates[selected] : undefined
  const runtime = selected ? kindState(selected) : undefined
  const installing = !!runtime?.installing || !!(state && isCliInstallActiveStage(state.stage))
  const existing = profiles.find((p) => p.kind === selected && !p.apiKey)
  const login = (kind: ProfileKind) => {
    if (existing && canUseOAuthLogin(kind)) openLogin(existing.id)
    else openAddAccount(kind)
  }

  return (
    <section aria-labelledby="wizard-title" className="mx-auto my-auto w-full max-w-xl rounded-xl border border-editor-hairline bg-surface px-5 py-5">
      <p className="text-[12px] text-ink-3 tabular-nums">{t('wizard.step', { n: selected ? 2 : 1 })}</p>
      <h1 id="wizard-title" className="mt-1 text-[22px] font-semibold tracking-tight text-ink">
        {selected ? t('wizard.connect', { name: assistantName(selected) }) : t('wizard.choose')}
      </h1>
      {selected ? (
        <>
          <p className="mt-1 text-[13px] text-ink-2">{t(runtime?.binaryPath ? 'wizard.signInHelp' : 'wizard.installHelp')}</p>
          {state && (
            <div className="mt-3 overflow-hidden rounded-md">
              <CliInstallPanel kind={selected} state={state} assistantName={assistantName(selected)}
                onCancel={() => void cancelInstall(selected)} onRetry={() => void install(selected)}
                onDismiss={() => dismissInstallState(selected)} onOpenProxySettings={() => openSettings('general')} />
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {installing ? (
              <span role="status" className="flex items-center gap-2 text-[13px] text-ink-2"><Spinner size={13} />{t('wizard.installing')}</span>
            ) : runtime?.binaryPath ? (
              <button type="button" className={btnRowPrimary} onClick={() => login(selected)}>{t('wizard.signIn')}</button>
            ) : state?.stage !== 'error' && state?.stage !== 'cancelled' ? (
              <button type="button" className={btnRowPrimary} onClick={() => void install(selected)}>{t('wizard.install')}</button>
            ) : null}
            <button type="button" className={btnGhost} onClick={() => select(null)}>{t('wizard.back')}</button>
          </div>
        </>
      ) : (
        <div className="mt-3 divide-y divide-hairline">
          {KINDS.map((kind) => (
            <button key={kind} type="button" onClick={() => select(kind)}
              className="mode-segment flex min-h-11 w-full items-center gap-2.5 rounded-md px-1.5 py-1.5 text-left hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent">
              <KindAvatar kind={kind} size={26} />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-ink">{assistantName(kind)}</span>
                <span className="block text-[12px] text-ink-2">{t(`wizard.engine.${kind}`)}</span>
              </span>
              <IconArrowRight size={14} className="shrink-0 text-ink-3" />
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
