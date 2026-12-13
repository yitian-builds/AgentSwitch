import { useEffect, useMemo, useState } from 'react'
import type { StoreNavigateEvent, StoreOpenParams } from '@shared/agentIndex'
import { CapabilityStoreView } from './components/CapabilityStore'
import { Toasts } from './components/Toasts'
import { GitWindowAppProvider } from './state/AppContext'
import { t, useI18n } from './state/i18n'

function parseInitialParams(): StoreOpenParams {
  const sp = new URLSearchParams(window.location.search)
  const out: StoreOpenParams = {}
  const tab = sp.get('tab')
  if (tab === 'installed' || tab === 'discover') out.tab = tab
  const category = sp.get('category')
  if (category) out.category = category
  const capabilityId = sp.get('capabilityId')
  if (capabilityId) out.capabilityId = capabilityId
  const drawerTab = sp.get('drawerTab')
  if (drawerTab === 'auth' || drawerTab === 'config') out.drawerTab = drawerTab
  const discoverSlug = sp.get('discoverSlug')
  if (discoverSlug) out.discoverSlug = discoverSlug
  const filter = sp.get('filter')
  if (filter === 'all' || filter === 'enabled' || filter === 'needs-auth' || filter === 'pinned') out.filter = filter
  const cwd = sp.get('cwd')
  if (cwd) out.cwd = cwd
  return out
}

function StoreWindowContent() {
  const { locale } = useI18n()
  const initial = useMemo(() => parseInitialParams(), [])
  const [projectDir, setProjectDir] = useState<string | null>(initial.cwd ?? null)
  const [navEvent, setNavEvent] = useState<StoreNavigateEvent | null>(() => ({ ...initial, at: Date.now() }))

  useEffect(() => {
    document.title = `${t('cap.title')} — AgentSwitch`
  }, [locale])

  useEffect(() => {
    const offNav = window.agentswitch.store.onNavigate((ev) => {
      if (ev.cwd !== undefined) setProjectDir(ev.cwd)
      setNavEvent(ev)
    })
    const offWs = window.agentswitch.store.onWorkspaceChanged(({ cwd }) => {
      setProjectDir(cwd)
    })
    return () => {
      offNav()
      offWs()
    }
  }, [])

  return (
    <div className="as-window-shell flex h-screen w-screen flex-col overflow-hidden bg-canvas text-ink">
      <CapabilityStoreView
        standalone
        projectDir={projectDir}
        externalNav={navEvent}
        onExternalNavConsumed={() => setNavEvent(null)}
      />
      <Toasts placement="bottom-right" />
    </div>
  )
}

export default function CapabilitiesStoreApp() {
  return (
    <GitWindowAppProvider>
      <StoreWindowContent />
    </GitWindowAppProvider>
  )
}
