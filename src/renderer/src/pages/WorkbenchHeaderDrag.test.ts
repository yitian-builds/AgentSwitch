import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('Main conversation window top header drag & double-click zoom architecture', () => {
  const indexCss = readFileSync(resolve(__dirname, '../index.css'), 'utf8')
  const appTsx = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8')
  const navRailTsx = readFileSync(resolve(__dirname, '../components/NavRail.tsx'), 'utf8')
  const workbenchTsx = readFileSync(resolve(__dirname, './WorkbenchPage.tsx'), 'utf8')
  const uiModeTsx = readFileSync(resolve(__dirname, '../components/UiModeControl.tsx'), 'utf8')
  const mainIndexTs = readFileSync(resolve(__dirname, '../../../main/index.ts'), 'utf8')

  it('defines canonical .as-drag-region and .as-no-drag classes, zoomed-window double-click unblocking rule, and removes the z-40 full-canvas pseudo-element overlay', () => {
    expect(indexCss).toContain('.as-drag-region')
    expect(indexCss).toContain('-webkit-app-region: drag;')
    expect(indexCss).toContain('app-region: drag;')
    expect(indexCss).toContain('.as-no-drag')
    expect(indexCss).toContain('-webkit-app-region: no-drag;')
    expect(indexCss).toContain('app-region: no-drag;')
    expect(indexCss).toContain("html[data-window-zoomed='true'] :is(.as-drag-region, .drag)")
    expect(indexCss).not.toContain('.dark .as-inset-canvas::after')
  })

  it('mounts <header data-workbench-header> outside @container/chat-pane and overflow-clip with full-height drag spacer and double-click zoom handler', () => {
    const headerIndex = workbenchTsx.indexOf('<header\n          data-workbench-header')
    const containerIndex = workbenchTsx.indexOf('@container/chat-pane')
    expect(headerIndex).toBeGreaterThan(-1)
    expect(containerIndex).toBeGreaterThan(headerIndex)

    const headerBlockMatch = workbenchTsx.match(/<header\s+data-workbench-header[\s\S]*?<\/header>/)
    expect(headerBlockMatch).not.toBeNull()
    const headerBlock = headerBlockMatch![0]

    // 1. Header shell is an explicit drag region with onDoubleClick={handleTitleBarDoubleClick}, select-none, and zero scroll containers
    expect(headerBlock).toContain('onDoubleClick={handleTitleBarDoubleClick}')
    expect(headerBlock).toContain('as-drag-region drag')
    expect(headerBlock).toContain('select-none')
    expect(headerBlock).not.toContain('overflow-x-auto')
    expect(headerBlock).not.toContain('overflow-auto')
    expect(headerBlock).not.toContain('overflow-clip')

    // 2. Thread title <h1> is explicitly marked as a drag region
    const titleMatch = headerBlock.match(/<h1[\s\S]*?>/)?.[0] ?? ''
    expect(titleMatch).toContain('data-workbench-header-title')
    expect(titleMatch).toContain('as-drag-region drag')
    expect(titleMatch).not.toContain('no-drag')

    // 3. Middle elastic blank area between title and right controls has h-full + flex-1 + as-drag-region
    const spacerMatch = headerBlock.match(/<div[\s\S]*?data-workbench-header-drag-spacer[\s\S]*?\/>/)?.[0] ?? ''
    expect(spacerMatch).toContain('as-drag-region drag')
    expect(spacerMatch).toContain('h-full')
    expect(spacerMatch).toContain('flex-1')
    expect(spacerMatch).not.toContain('no-drag')

    // 4. Right controls wrapper does NOT put no-drag on the outer container
    const actionsWrapperMatch = headerBlock.match(/<div\s+data-workbench-header-actions[\s\S]*?>/)?.[0] ?? ''
    expect(actionsWrapperMatch).not.toContain('no-drag')
    expect(actionsWrapperMatch).not.toContain('flex-1')

    // 5. Top 8px inset gap above the rounded canvas and NavRail header also carry as-drag-region and handleTitleBarDoubleClick without pointer-events-none
    const topStripMatch = appTsx.match(/<div[\s\S]*?data-window-top-drag-strip[\s\S]*?\/>/)?.[0] ?? ''
    expect(topStripMatch).toContain('as-drag-region drag')
    expect(topStripMatch).toContain('onDoubleClick={handleTitleBarDoubleClick}')
    expect(topStripMatch).not.toContain('pointer-events-none')
    expect(navRailTsx).toContain('as-drag-region drag')
    expect(navRailTsx).toContain('onDoubleClick={handleTitleBarDoubleClick}')
    expect(uiModeTsx).toContain('as-no-drag no-drag')
  })

  it('configures main BrowserWindow with explicit macOS native drag, double-click zoom capabilities, and windowZoomController tracking', () => {
    expect(mainIndexTs).toContain("titleBarStyle: 'hiddenInset'")
    expect(mainIndexTs).toContain('resizable: true')
    expect(mainIndexTs).toContain('maximizable: true')
    expect(mainIndexTs).toContain('minimizable: true')
    expect(mainIndexTs).toContain('movable: true')
    expect(mainIndexTs).toContain('windowZoomController.track')
    expect(mainIndexTs).toContain('sanitizeSavedWindowBounds')
  })
})
