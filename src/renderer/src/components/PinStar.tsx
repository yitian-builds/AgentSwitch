import { t } from '../state/i18n'
import { IconStar } from './icons'

/**
 * Pin star shared by the composer panels (MCP, Skills, `/`). The 20×20 slot is always mounted so
 * the star appearing on hover never shifts the badge next to it. Rows use the named group
 * `group/row`, so hovering an outer container can't reveal every star at once.
 */
export function PinStar({ pinned, visible, onToggle }: { pinned: boolean; visible: boolean; onToggle: () => void }) {
  return (
    <span data-pin-slot className="grid size-5 shrink-0 place-items-center">
      <button
        type="button"
        aria-label={t(pinned ? 'ext.unpin' : 'ext.pin')}
        aria-pressed={pinned}
        title={t(pinned ? 'ext.unpin' : 'ext.pin')}
        data-pin-state={pinned ? 'pinned' : visible ? 'reveal' : 'idle'}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation()
          onToggle()
        }}
        className={`grid size-5 place-items-center rounded-[5px] transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-desktop)] hover:bg-(--as-hover-bg) focus-visible:opacity-100 ${
          pinned ? 'text-warn opacity-100' : `text-ink-3 hover:text-ink ${visible ? 'opacity-100' : 'opacity-0 group-hover/row:opacity-100'}`
        }`}
      >
        <IconStar size={13} filled={pinned} />
      </button>
    </span>
  )
}
