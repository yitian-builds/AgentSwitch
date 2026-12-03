import { useEffect, useState } from 'react'
import type { OnboardingState } from '@shared/types'
import { useAppData } from './AppContext'
import { isSignedIn } from '../lib/ui'

/**
 * Full setup guide, opened from Settings → General. The workbench owns first-run setup.
 */

let state: OnboardingState | null = null
let manual = false
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())

let loading: Promise<void> | null = null
const load = () =>
  (loading ??= window.agentswitch.onboarding.get().then((s) => {
    state = s
    emit()
  }))

export function openOnboarding(): void {
  manual = true
  emit()
}

export async function finishOnboarding(): Promise<void> {
  manual = false
  state = { completed: true, firstRun: state?.firstRun ?? false }
  emit()
  await window.agentswitch.onboarding.set(true)
}

export function useOnboarding(): boolean {
  const { loaded, profiles } = useAppData()
  const [, force] = useState(0)
  useEffect(() => {
    const f = () => force((n) => n + 1)
    subs.add(f)
    void load()
    return () => void subs.delete(f)
  }, [])
  const ready = !!state && !state.completed && loaded && profiles.some(isSignedIn)
  useEffect(() => {
    if (ready && !manual) void finishOnboarding()
  }, [ready])
  return manual
}
