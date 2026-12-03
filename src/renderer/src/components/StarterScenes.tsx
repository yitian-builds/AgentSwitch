import type { ProfileState } from '@shared/types'
import { getStarterCards } from '../lib/starterCards'
import type { UiMode } from '../lib/uiMode'
import { t, useI18n } from '../state/i18n'
import { IconArrowRight, IconAt, IconFile, IconFolderTree } from './icons'

const icons = {
  summarize: IconFile, review: IconAt, plan: IconFolderTree, ask: IconArrowRight,
  changes: IconFile, debug: IconAt, architecture: IconFolderTree
}

export function StarterScenes({ mode, profiles, driverId, onPick, onConnect }: {
  mode: UiMode
  profiles: ProfileState[]
  driverId: string | null
  onPick: (prompt: string, leadId?: string) => void
  onConnect: () => void
}) {
  const { locale } = useI18n()
  return (
    <section className="mx-auto my-auto w-full max-w-2xl py-4">
      <h1 className="text-center text-[28px] leading-tight font-semibold tracking-tight text-ink">{t('starter.title')}</h1>
      <p className="mt-1.5 mb-5 text-center text-[13px] text-ink-2">{t('starter.subtitle')}</p>
      <div className="grid gap-3 @min-[640px]/chat-pane:grid-cols-2">
        {getStarterCards(mode, { locale, profiles, driverId }).map((scene) => {
          const Icon = icons[scene.id]
          return (
            <button type="button" key={scene.id}
              onClick={() => scene.needsReviewer ? onConnect() : onPick(scene.prompt, scene.leadId)}
              className="card-hover group flex min-w-0 flex-col items-start rounded-xl border border-editor-hairline bg-surface-2 p-4 text-left hover:bg-elevated focus-visible:outline-2 focus-visible:outline-accent">
              <span className="mb-2 inline-flex items-center gap-1.5 rounded-md bg-(--as-hover-bg) px-1.5 py-0.5 text-[11px] font-medium text-ink-2">
                <Icon size={13} className="shrink-0" aria-hidden /> {t(`starter.badge.${scene.id}`)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-ink">{scene.title}</span>
                <span className="mt-0.5 block text-[12px] leading-snug text-ink-2">{scene.needsReviewer ? t('starter.addReviewer') : scene.description}</span>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
