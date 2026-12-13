import './lib/legacyStorage' // first: copies AgentMux-era localStorage keys before stores load
import './state/theme' // before first paint: applies .dark from the saved appearance
import './state/i18n' // before first paint: UI language from settings.json
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { installAutoHideScrollbars } from './lib/scrollbar'
import { initWindowZoomBridge } from './lib/titleBarZoom'
import './index.css'

installAutoHideScrollbars()
initWindowZoomBridge()

const root = createRoot(document.getElementById('root')!)
const windowMode = new URLSearchParams(window.location.search).get('window')
const isGitWindow = windowMode === 'git'
const isStoreWindow = windowMode === 'store'

if (isGitWindow) {
  void import('./GitWorkbenchApp').then(({ default: GitWorkbenchApp }) => {
    root.render(
      <StrictMode>
        <GitWorkbenchApp />
      </StrictMode>
    )
  })
} else if (isStoreWindow) {
  void import('./CapabilitiesStoreApp').then(({ default: CapabilitiesStoreApp }) => {
    root.render(
      <StrictMode>
        <CapabilitiesStoreApp />
      </StrictMode>
    )
  })
} else {
  void import('./App').then(({ default: App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>
    )
  })
}
