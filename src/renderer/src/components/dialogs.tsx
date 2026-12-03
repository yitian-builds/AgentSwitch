import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { API_KEY_PAGES, REASONIX_MODELS, type ReasonixModel, type ApiKeyConfig, type ProfileKind, type ProfileState } from '@shared/types'
import { canUseOAuthLogin, getProviderCapabilities } from '@shared/providerCapabilities'
import { ipcError, useAppActions, useAppData, useAppOverlays } from '../state/AppContext'
import { KIND_META, btnDanger, btnGhost, btnPrimary, btnSecondary, inputCls } from '../lib/ui'
import { KindAvatar, Modal, ModalBody, ModalFooter, ProfileAvatar } from './common'
import { t } from '../state/i18n'

type StandardKind = Exclude<ProfileKind, 'reasonix'>
type Conn = 'subscription' | ApiKeyConfig['provider']

function suggestName(kind: ProfileKind, used: string[], conn: Conn = 'subscription'): string {
  for (let n = 1; ; n++) {
    const name =
      conn === 'deepseek' ? t('acct.deepseekName', { n }) : conn === 'custom' ? t('acct.customName', { n }) : t('acct.defaultName', { kind: KIND_META[kind].name, n })
    if (!used.includes(name)) return name
  }
}

const connectionsFor = (kind: ProfileKind): Conn[] =>
  getProviderCapabilities(kind).supportsThirdPartyApiKey ? ['subscription', 'official', 'deepseek', 'custom'] : ['subscription', 'official']

const connLabel = (kind: StandardKind, c: Conn): string =>
  c === 'subscription'
    ? t(`add.conn.subscription.${kind}`)
    : c === 'official'
      ? t(`add.conn.official.${kind}`)
      : c === 'deepseek'
        ? t('add.conn.deepseek')
        : t('add.conn.custom')

/** Create a new isolated account; optionally go straight into login. */
export function AddAccountModal() {
  const { addRequest } = useAppOverlays()
  if (!addRequest) return null
  return !canUseOAuthLogin(addRequest.kind) ? <ReasonixAccountModal /> : <StandardAccountModal kind={addRequest.kind as StandardKind} />
}

function StandardAccountModal({ kind }: { kind: StandardKind }) {
  const { addRequest } = useAppOverlays()
  const { profiles, kindState } = useAppData()
  const { closeAddAccount, openLogin, toast } = useAppActions()
  const meta = KIND_META[kind]
  const used = profiles.map((p) => p.name)
  const [name, setName] = useState(() => suggestName(kind, used))
  const [nameEdited, setNameEdited] = useState(false)
  const [conn, setConn] = useState<Conn>('subscription')
  const [key, setKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [models, setModels] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const usesKey = conn !== 'subscription'
  const keyPage = conn === 'deepseek' ? API_KEY_PAGES.deepseek : conn === 'official' ? API_KEY_PAGES[kind] : null

  const pickConn = (c: Conn) => {
    setConn(c)
    setError(null)
    if (!nameEdited) setName(suggestName(kind, used, c))
  }
  const inputRef = useRef<HTMLInputElement>(null)
  const installed = !!kindState(kind)?.binaryPath

  useEffect(() => {
    inputRef.current?.select()
  }, [])

  const create = async (andLogin: boolean) => {
    if (usesKey && !key.trim()) return setError(t('apikey.empty'))
    setBusy(true)
    setError(null)
    try {
      const connect = usesKey
        ? {
            apiKey: {
              provider: conn,
              ...(conn === 'custom' ? { baseUrl, models: models.split(/[,\n]/).map((m) => m.trim()).filter(Boolean) } : {})
            } as ApiKeyConfig,
            key
          }
        : undefined
      const id = await window.agentswitch.profiles.add(kind, name, connect)
      setKey('')
      addRequest?.onCreated?.(id)
      closeAddAccount()
      if (andLogin && !usesKey) openLogin(id)
      else toast({ kind: 'success', title: t('add.added', { name: name.trim() || t('add.newAccount') }) })
    } catch (e) {
      if (usesKey) setError(ipcError(e))
      else toast({ kind: 'error', title: t('add.failed'), desc: ipcError(e) })
      setBusy(false)
    }
  }

  return (
    <Modal size="md" headerLeading={<KindAvatar kind={kind} size={26} />} label={t('add.title', { name: meta.name })} onClose={closeAddAccount}>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          void create(installed)
        }}
      >
        <ModalBody>
            <p className="text-[13px] text-ink-2">{t('add.desc')}</p>


          <div className="mt-6" role="radiogroup" aria-label={t('add.connect')}>
            <div className="mb-1.5 text-[13px] font-medium text-ink">{t('add.connect')}</div>
            <div className="flex flex-col gap-1">
              {connectionsFor(kind).map((c) => (
                <label key={c} className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] text-ink hover:bg-fill">
                  <input type="radio" name="conn" checked={conn === c} onChange={() => pickConn(c)} className="accent-accent" />
                  {connLabel(kind, c)}
                </label>
              ))}
            </div>
          </div>

          {usesKey && (
            <div className="mt-4 flex flex-col gap-4">
              {conn === 'custom' && (
                <>
                  <div>
                    <div className="mb-1.5 text-[13px] font-medium text-ink">{t('apikey.baseUrl')}</div>
                    <input className={inputCls + ' h-10'} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://example.com/anthropic" spellCheck={false} />
                  </div>
                  <div>
                    <div className="mb-1.5 text-[13px] font-medium text-ink">{t('apikey.models')}</div>
                    <textarea className={inputCls + ' min-h-[64px] py-2'} value={models} onChange={(e) => setModels(e.target.value)} spellCheck={false} />
                    <div className="mt-1.5 text-[12px] text-ink-3">{t('apikey.modelsHint')}</div>
                  </div>
                </>
              )}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[13px] font-medium text-ink">{t('apikey.key')}</span>
                  {keyPage && (
                    <button type="button" className="text-[13px] font-medium text-accent hover:text-accent-hover" onClick={() => void window.agentswitch.sys.openExternal(keyPage)}>
                      {t('apikey.getKey')}
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  className={inputCls + ' h-10'}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder={t('apikey.keyPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="mt-1.5 text-[12px] text-ink-3">{t(kind === 'kiro' ? 'apikey.kiroKeyHint' : 'apikey.keyHint')}</div>
              </div>
            </div>
          )}

          <div className="mt-6">
            <div className="mb-1.5 text-[13px] font-medium text-ink">{t('add.name')}</div>
            <input
              ref={inputRef}
              className={inputCls + ' h-10'}
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                setNameEdited(true)
              }}
              placeholder={t('add.namePlaceholder', { name: meta.name })}
            />
            <div className="mt-1.5 text-[12px] text-ink-3">{t('add.nameHint')}</div>
          </div>

          {error && <div className="mt-4 min-w-0 rounded-xl bg-danger-soft px-4 py-3 text-[13px] leading-relaxed break-words [overflow-wrap:anywhere] text-danger">{error}</div>}

          {!installed && (
            <div className="mt-4 rounded-xl bg-warn-soft px-4 py-3 text-[13px] leading-relaxed text-warn">
              {t('add.notInstalled', { cli: meta.cli })}
            </div>
          )}

        </ModalBody>
        <ModalFooter>
          <button type="button" className={btnSecondary} onClick={closeAddAccount}>
            {t('common.cancel')}
          </button>
          {installed && !usesKey ? (
            <>
              <button type="button" className={btnSecondary} disabled={busy} onClick={() => void create(false)}>
                {t('add.onlyAdd')}
              </button>
              <button type="submit" className={btnPrimary} disabled={busy}>
                {t('add.addAndLogin')}
              </button>
            </>
          ) : (
            <button type="submit" className={btnPrimary} disabled={busy}>
              {t('add.add')}
            </button>
          )}
        </ModalFooter>
      </form>
    </Modal>
  )
}

function ReasonixAccountModal() {
  const { addRequest } = useAppOverlays()
  const { profiles, kindState } = useAppData()
  const { closeAddAccount, toast } = useAppActions()
  const [name, setName] = useState(() => suggestName('reasonix', profiles.map((p) => p.name)))
  const [choice, setChoice] = useState<'import' | 'managed' | null>(null)
  const [canImport, setCanImport] = useState<boolean | null>(null)
  const [key, setKey] = useState('')
  const [defaultModel, setDefaultModel] = useState<ReasonixModel>(REASONIX_MODELS[0])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const installed = !!kindState('reasonix')?.binaryPath
  const mode = choice ?? (canImport === false ? 'managed' : 'import')

  useEffect(() => {
    let active = true
    void window.agentswitch.profiles.reasonixCanImport().then(
      (available) => { if (active) setCanImport(available) },
      () => { if (active) setCanImport(false) }
    )
    return () => { active = false }
  }, [])

  const create = async () => {
    if (mode === 'import' && !canImport) return
    if (mode === 'managed' && !key.trim()) return setError(t('apikey.empty'))
    setBusy(true)
    setError(null)
    try {
      const connect = mode === 'import' ? { reasonix: 'import' as const } : { reasonix: 'managed' as const, key, defaultModel }
      const id = await window.agentswitch.profiles.add('reasonix', name, connect)
      setKey('')
      addRequest?.onCreated?.(id)
      closeAddAccount()
      toast({ kind: 'success', title: t('add.added', { name: name.trim() || t('add.newAccount') }) })
    } catch (e) {
      setError(ipcError(e))
      setBusy(false)
    }
  }

  return (
    <Modal size="md" headerLeading={<KindAvatar kind="reasonix" size={26} />} label={t('add.title', { name: 'Reasonix' })} onClose={closeAddAccount}>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <ModalBody>

          <fieldset className="mt-5 space-y-1">
            <legend className="mb-1 text-[13px] font-medium text-ink">{t('add.connect')}</legend>
            <label className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] text-ink has-disabled:text-ink-3">
              <input
                type="radio"
                name="conn"
                className="accent-accent"
                checked={mode === 'import'}
                disabled={!canImport || busy}
                onChange={() => {
                  setChoice('import')
                  setKey('')
                  setError(null)
                }}
              />
              {t('reasonix.import')}
            </label>
            {canImport === false && <p className="px-2 text-[12px] text-ink-3">{t('reasonix.importUnavailable')}</p>}
            <label className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] text-ink">
              <input
                type="radio"
                name="conn"
                className="accent-accent"
                checked={mode === 'managed'}
                disabled={busy}
                onChange={() => {
                  setChoice('managed')
                  setError(null)
                }}
              />
              {t('reasonix.managed')}
            </label>
          </fieldset>
          <label className="mt-4 block text-[13px] font-medium text-ink">
            {t('add.name')}
            <input className={inputCls + ' mt-1.5'} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
          </label>
          {mode === 'managed' && (
            <div className="mt-4 space-y-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label htmlFor="reasonix-key" className="text-[13px] font-medium text-ink">DeepSeek {t('apikey.key')}</label>
                  <button type="button" className="text-[13px] text-accent" onClick={() => void window.agentswitch.sys.openExternal(API_KEY_PAGES.reasonix)}>
                    {t('apikey.getKey')}
                  </button>
                </div>
                <input id="reasonix-key" type="password" className={inputCls} value={key} onChange={(e) => setKey(e.target.value)}
                  autoComplete="off" spellCheck={false} disabled={busy} aria-describedby="reasonix-key-note" />
                <p id="reasonix-key-note" className="mt-1.5 text-[12px] leading-relaxed text-warn">{t('reasonix.plaintext')}</p>
              </div>
              <label className="block text-[13px] font-medium text-ink">
                {t('cfg.defaultModel')}
                <select className={inputCls + ' mt-1.5'} value={defaultModel} disabled={busy}
                  onChange={(e) => setDefaultModel(e.target.value as ReasonixModel)}>
                  {REASONIX_MODELS.map((model) => <option key={model} value={model}>{model}</option>)}
                </select>
              </label>
            </div>
          )}
          {error && <p role="alert" className="mt-4 min-w-0 text-[13px] break-words [overflow-wrap:anywhere] text-danger">{error}</p>}
          {!installed && (
            <div className="mt-4 rounded-xl bg-warn-soft px-4 py-3 text-[13px] text-warn">
              <p>{t('add.notInstalled', { cli: 'reasonix' })}</p>
              <code className="mt-1 block">npm i -g reasonix</code>
              <p className="mt-1 text-[12px]">{t('reasonix.unmaintained')}</p>
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <button type="button" className={btnSecondary} onClick={closeAddAccount}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={busy || (mode === 'import' && !canImport)}>{t('add.add')}</button>
        </ModalFooter>
      </form>
    </Modal>
  )
}

/** Vendor page where the account's kind of key is created. */
export const keyPageOf = (p: Pick<ProfileState, 'kind' | 'apiKey'>): string | null =>
  !canUseOAuthLogin(p.kind) ? API_KEY_PAGES[p.kind] : p.apiKey?.provider === 'deepseek' ? API_KEY_PAGES.deepseek : p.apiKey?.provider === 'official' ? API_KEY_PAGES[p.kind] : null

/** Replace an API-key account's key. The old key is never shown. */
export function ChangeKeyModal({ profile, onClose }: { profile: ProfileState; onClose: () => void }) {
  const { toast } = useAppActions()
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const page = keyPageOf(profile)
  const submit = async () => {
    if (!key.trim()) return setError(t('apikey.empty'))
    setBusy(true)
    try {
      await window.agentswitch.profiles.setKey(profile.id, key)
      setKey('')
      onClose()
      toast({ kind: 'success', title: t('apikey.changed') })
    } catch (e) {
      setError(ipcError(e))
      setBusy(false)
    }
  }
  return (
    <Modal size="md" headerLeading={<ProfileAvatar profile={profile} size={26} />} label={t('apikey.changeTitle', { name: profile.name })} onClose={onClose}>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <ModalBody>
            <p className="text-[13px] text-ink-2">{t(canUseOAuthLogin(profile.kind) ? 'apikey.changeDesc' : 'reasonix.plaintext')}</p>

          <div className="mt-5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[13px] font-medium text-ink">{t('apikey.key')}</span>
              {page && (
                <button type="button" className="text-[13px] font-medium text-accent hover:text-accent-hover" onClick={() => void window.agentswitch.sys.openExternal(page)}>
                  {t('apikey.getKey')}
                </button>
              )}
            </div>
            <input
              autoFocus
              type="password"
              className={inputCls + ' h-10'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={t('apikey.keyPlaceholder')}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          {error && <div className="mt-3 min-w-0 text-[13px] break-words [overflow-wrap:anywhere] text-danger">{error}</div>}
        </ModalBody>
        <ModalFooter>
          <button type="button" className={btnSecondary} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className={btnPrimary} disabled={busy}>
            {t('common.save')}
          </button>
        </ModalFooter>
      </form>
    </Modal>
  )
}

export function ConfirmDialog() {
  const { confirmState: c } = useAppOverlays()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const okRef = useRef<HTMLButtonElement>(null)
  const [checked, setChecked] = useState(false)
  useLayoutEffect(() => {
    setChecked(false)
    const target = c?.destructive ? cancelRef : okRef
    target.current?.focus({ preventScroll: true })
  }, [c])
  if (!c) return null
  return (
    <Modal size="sm" onClose={() => c.resolve(false)} native={c.native} label={c.title}>
      <ModalBody>
        <div className="mt-2 min-w-0 text-[14px] leading-relaxed break-words [overflow-wrap:anywhere] text-ink-2">{c.message}</div>
        {c.option && (
          <label className="mt-4 flex cursor-default items-start gap-2.5 rounded-[12px] bg-surface-2 px-3 py-2.5">
            <input
              type="checkbox"
              className="mt-[3px] accent-red"
              checked={checked}
              onChange={(e) => {
                setChecked(e.target.checked)
                c.option!.onChange(e.target.checked)
              }}
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium break-words [overflow-wrap:anywhere] text-ink">{c.option.label}</span>
              {c.option.hint && <span className="mt-0.5 block text-[12px] leading-relaxed break-words [overflow-wrap:anywhere] text-ink-3">{c.option.hint}</span>}
            </span>
          </label>
        )}
      </ModalBody>
      <ModalFooter>
          <button ref={cancelRef} className={btnSecondary} onClick={() => c.resolve(false)}>
            {t('common.cancel')}
          </button>
          <button
            ref={okRef}
            className={c.destructive ? btnDanger : btnPrimary}
            onClick={() => c.resolve(true)}
          >
            {c.confirmLabel}
          </button>
      </ModalFooter>
    </Modal>
  )
}

/** Per-CLI settings: executable name and install command. */
export function CliConfigModal({ kind }: { kind: ProfileKind }) {
  const { kindState } = useAppData()
  const { openCliConfig, toast } = useAppActions()
  const k = kindState(kind)!
  const [binary, setBinary] = useState(k.binary)
  const [installCommand, setInstallCommand] = useState(k.installCommand)
  const [updateCommand, setUpdateCommand] = useState(k.updateCommand)
  const meta = KIND_META[kind]
  const mono = inputCls + ' font-mono text-[13px]'
  const close = () => openCliConfig(null)

  const save = async () => {
    await window.agentswitch.cli.update(kind, { binary, installCommand, updateCommand })
    toast({ kind: 'success', title: t('cli.saved', { cli: meta.cli }) })
    close()
  }
  const reset = async () => {
    await window.agentswitch.cli.reset(kind)
    close()
  }

  return (
    <Modal label={meta.cli} onClose={close} size="md" headerLeading={<KindAvatar kind={kind} size={26} />}>
      <ModalBody className="space-y-4">
        <p className="text-[13px] text-ink-2">{t('cli.subtitle', { name: meta.name })}</p>
        <div>
          <div className="mb-1.5 text-[13px] font-medium text-ink">{t('cli.binary')}</div>
          <input className={mono} value={binary} onChange={(e) => setBinary(e.target.value)} />
          <div className="mt-1.5 min-w-0 text-[12px] break-words [overflow-wrap:anywhere] text-ink-3">{t('cli.binaryHint')}{k.binaryPath ? t('cli.binaryCurrent', { path: k.binaryPath }) : ''}</div>
        </div>
        <div>
          <div className="mb-1.5 text-[13px] font-medium text-ink">{t('cli.installCmd')}</div>
          <input className={mono} value={installCommand} onChange={(e) => setInstallCommand(e.target.value)} />
          <div className="mt-1.5 text-[12px] text-ink-3">{t('cli.installHint')}</div>
        </div>
        <div>
          <div className="mb-1.5 text-[13px] font-medium text-ink">{t('cli.updateCmd')}</div>
          <input className={mono} value={updateCommand} onChange={(e) => setUpdateCommand(e.target.value)} placeholder={t('cli.updatePlaceholder')} />
          <div className="mt-1.5 text-[12px] text-ink-3">{t('cli.updateHint')}</div>
        </div>
      </ModalBody>
      <ModalFooter>
        <button className={btnGhost + ' mr-auto'} onClick={() => void reset()}>
          {t('cli.resetDefault')}
        </button>
        <div className="flex gap-2.5">
          <button className={btnSecondary} onClick={close}>
            {t('common.cancel')}
          </button>
          <button className={btnPrimary} onClick={() => void save()}>
            {t('common.save')}
          </button>
        </div>
      </ModalFooter>
    </Modal>
  )
}
