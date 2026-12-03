import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

it.each([
  [{}, false],
  [{ showGitTools: 'true' }, false],
  [{ showGitTools: true }, true]
])('loads Git management from %j as %s', async (stored, expected) => {
  vi.resetModules()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'agentswitch.settings.v1' ? JSON.stringify(stored) : null
  })

  const { getSettings } = await import('./settings')
  expect(getSettings().showGitTools).toBe(expected)
})

it.each([
  [{}, 'simple'],
  [{ showDebugTerminal: true }, 'developer'],
  [{ showGitTools: true }, 'developer'],
  [{ uiMode: 'simple', showGitTools: true }, 'simple'],
  [{ uiMode: 'unknown', showGitTools: true }, 'simple']
])('migrates the workbench mode from %j to %s', async (stored, expected) => {
  vi.resetModules()
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(stored) })
  const { getSettings } = await import('./settings')
  expect(getSettings().uiMode).toBe(expected)
})

it('persists the explicitly selected mode and restores it on reload', async () => {
  vi.resetModules()
  const items = new Map([['agentswitch.settings.v1', JSON.stringify({ showGitTools: true })]])
  vi.stubGlobal('localStorage', { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => items.set(key, value) })
  const { setSetting, getSettings } = await import('./settings')
  setSetting('uiMode', 'simple')
  expect(getSettings().uiMode).toBe('simple')
  vi.resetModules()
  expect((await import('./settings')).getSettings()).toMatchObject({ uiMode: 'simple', showGitTools: true })
})
