import type { ProfileState } from '@shared/types'
import { translate, type Locale } from '@shared/i18n'
import { isReady, isSignedIn } from './profileReadiness'
import type { UiMode } from './uiMode'

const scenes = {
  simple: ['summarize', 'review', 'plan', 'ask'],
  developer: ['changes', 'debug', 'review', 'architecture']
} as const

export function getStarterCards(mode: UiMode, ctx: { locale: Locale; profiles: ProfileState[]; driverId?: string | null }) {
  const ready = ctx.profiles.filter(isReady)
  const driver = ready.find(({ id }) => id === ctx.driverId) ?? ready[0]
  const reviewer = ready.find(({ id, name }) => id !== driver?.id && name !== driver?.name)
  return scenes[mode].map((id) => {
    const titleKey = id === 'review' && mode === 'developer' ? 'starter.devReview' : `starter.${id}` as const
    return {
      id,
      title: translate(ctx.locale, titleKey),
      description: translate(ctx.locale, `starter.${id}.desc`),
      prompt: id === 'review' && reviewer
        ? translate(ctx.locale, 'starter.review.multi', { reviewer: `@${reviewer.name}` })
        : translate(ctx.locale, `starter.${id}.prompt`),
      leadId: id === 'review' ? driver?.id : undefined,
      needsReviewer: id === 'review' && !reviewer
    }
  })
}

export function fillStarterPrompt(draft: string, prompt: string): string {
  return draft.trim() ? `${draft}\n\n${prompt}` : prompt
}

export function shouldShowZeroAccountWizard(loaded: boolean, profiles: ProfileState[]): boolean {
  return loaded && !profiles.some(isSignedIn)
}
