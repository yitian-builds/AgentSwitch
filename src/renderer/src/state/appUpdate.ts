import { useSyncExternalStore } from 'react'
import { createInitialAppUpdateState, type AppInstallRestriction, type AppUpdateState } from '@shared/appUpdate'

let currentState: AppUpdateState = createInitialAppUpdateState('0.0.0')
let initialized = false
const listeners = new Set<() => void>()

function emit(next: AppUpdateState): void {
  currentState = next
  for (const listener of listeners) listener()
}

function ensureInit(): void {
  if (initialized) return
  initialized = true
  if (typeof window === 'undefined' || !window.agentswitch?.update) return
  window.agentswitch.update.onChanged(emit)
  void window.agentswitch.update.getState().then(emit).catch(() => {})
}

function subscribe(listener: () => void): () => void {
  ensureInit()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useAppUpdate(): AppUpdateState {
  return useSyncExternalStore(subscribe, () => currentState, () => currentState)
}

export async function checkForAppUpdate(force = true): Promise<AppUpdateState> {
  ensureInit()
  const next = await window.agentswitch.update.check(force)
  emit(next)
  return next
}

export async function downloadAppUpdate(): Promise<AppUpdateState> {
  ensureInit()
  const next = await window.agentswitch.update.download()
  emit(next)
  return next
}

export async function cancelAppUpdate(): Promise<AppUpdateState> {
  ensureInit()
  const next = await window.agentswitch.update.cancel()
  emit(next)
  return next
}

export async function installAppUpdate(): Promise<{ ok: boolean; restriction?: AppInstallRestriction; error?: string }> {
  ensureInit()
  return window.agentswitch.update.install()
}

export async function revealUpdateInstaller(): Promise<boolean> {
  ensureInit()
  return window.agentswitch.update.revealInstaller()
}
