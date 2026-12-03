import { expect, it } from 'vitest'
import type { ProfileState } from '@shared/types'
import { fillStarterPrompt, getStarterCards, shouldShowZeroAccountWizard } from './starterCards'

const profile = (id: string, name: string, status: ProfileState['status'] = 'idle') =>
  ({ id, name, status }) as ProfileState

it('offers four mode-specific starters and fills Composer while preserving existing text', () => {
  const simple = getStarterCards('simple', { locale: 'zh-CN', profiles: [] })
  const dev = getStarterCards('developer', { locale: 'zh-CN', profiles: [] })
  expect(simple.map(({ id }) => id)).toEqual(['summarize', 'review', 'plan', 'ask'])
  expect(dev.map(({ id }) => id)).toEqual(['changes', 'debug', 'review', 'architecture'])
  expect(fillStarterPrompt('', simple[0].prompt)).toBe(simple[0].prompt)
  expect(fillStarterPrompt('我的草稿', simple[0].prompt)).toBe(`我的草稿\n\n${simple[0].prompt}`)
})

it('uses an available second account and skips the driver or unavailable accounts', () => {
  const profiles = [profile('a', 'Claude'), profile('b', 'Gemini', 'rate_limited'), profile('c', 'Codex Work')]
  const review = getStarterCards('simple', { locale: 'en', profiles, driverId: 'a' })[1]
  expect(review).toMatchObject({ id: 'review', needsReviewer: false })
  expect(review.prompt).toContain('@Codex Work')
  expect(review.prompt).not.toContain('@Claude')
  expect(getStarterCards('developer', { locale: 'en', profiles: profiles.slice(0, 2), driverId: 'a' })[2].needsReviewer).toBe(true)
})

it('shows the wizard after loading only when no account is connected', () => {
  expect(shouldShowZeroAccountWizard(false, [])).toBe(false)
  expect(shouldShowZeroAccountWizard(true, [])).toBe(true)
  expect(shouldShowZeroAccountWizard(true, [profile('a', 'Claude', 'not_logged_in')])).toBe(true)
  expect(shouldShowZeroAccountWizard(true, [profile('a', 'Claude', 'rate_limited')])).toBe(false)
})
