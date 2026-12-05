import { t } from '../state/i18n'
import { setSetting, useSettings } from '../state/settings'

export function UiModeControl() {
  const { uiMode } = useSettings()
  return (
    <div role="group" aria-label={t('mode.label')} className="as-no-drag no-drag flex shrink-0 items-center gap-0.5 rounded-lg border border-editor-hairline bg-(--as-hover-bg) p-0.5 whitespace-nowrap">
      {(['simple', 'developer'] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          aria-pressed={uiMode === mode}
          title={t(mode === 'simple' ? 'mode.simpleHint' : 'mode.developerHint')}
          onClick={() => setSetting('uiMode', mode)}
          className="as-no-drag no-drag mode-segment h-6 rounded-md px-1.5 text-[12px] font-medium text-ink-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-pressed:bg-elevated aria-pressed:text-ink aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
        >
          {t(`mode.${mode}`)}
        </button>
      ))}
    </div>
  )
}
