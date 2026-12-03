import { createContext, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useChat } from '../state/chat'
import { menuItemCls, menuSepCls } from '../lib/ui'
import { AnchoredPopover } from './AnchoredPopover'
import { baseName } from '../lib/fileUrl'
import { t } from '../state/i18n'
import { IconCheck, IconChevronDown, IconCopy, IconFolder, IconLock, IconPlus, IconX } from './icons'

const ProjectBarAnchorContext = createContext<RefObject<HTMLElement | null> | null>(null)

export function useProjectBarAnchor() {
  return useContext(ProjectBarAnchorContext)
}

/** /Users/name/x -> ~/x (display only). */
export const tildePath = (p: string) => p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')

const RECENT_MAX = 8

/** Project folders used by earlier chats, most recent first. */
function useRecentProjects(): string[] {
  const chat = useChat()
  return useMemo(() => {
    const seen = new Set<string>()
    for (const th of [...chat.threads].sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (th.projectDir && !seen.has(th.projectDir)) seen.add(th.projectDir)
      if (seen.size >= RECENT_MAX) break
    }
    return [...seen]
  }, [chat.threads])
}

const item = menuItemCls()

/**
 * Context line under the composer: the chat's project folder. Before the first message it can
 * be switched or cleared. Started chats rebind the project through a separate action.
 */
export function ProjectBar({
  dir,
  locked,
  projectMissing = false,
  onRebind,
  onChange,
  onPick,
  onNewHere,
  gitBranch,
  showPaths = true
}: {
  dir: string | null
  locked: boolean
  projectMissing?: boolean
  onRebind?: () => void
  onChange: (dir: string | null) => void
  onPick: () => void
  onNewHere: (dir: string | null) => void
  gitBranch?: ReactNode
  showPaths?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const recent = useRecentProjects()
  const close = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }

  return (
    <ProjectBarAnchorContext.Provider value={barRef}>
    <div ref={barRef} className="relative mt-2 flex min-w-0 items-center gap-1 px-2 whitespace-nowrap">
      <div className="min-w-0 flex-1">
        <button ref={trigger} type="button" aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className={`flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] whitespace-nowrap transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07] ${open ? 'bg-black/[0.05] dark:bg-white/[0.07]' : ''}`}
          title={[(dir && (showPaths ? dir : baseName(dir))) ?? t('wb.projectHint'), projectMissing ? t(dir ? 'proj.missing' : 'proj.unlinked') : null, locked ? t('proj.lockedHint') : null].filter(Boolean).join('\n')}
        >
          <IconFolder size={14} className={`shrink-0 ${projectMissing ? 'text-warn' : dir ? 'text-accent' : 'text-ink-3'}`} />
          {dir ? (
            <>
              <span className={`max-w-[12rem] min-w-0 shrink truncate font-medium ${projectMissing ? 'text-warn' : 'text-ink'}`}>{baseName(dir)}</span>
              {showPaths && <span className="hidden min-w-0 truncate text-ink-3 @min-[480px]:inline">{tildePath(dir)}</span>}
            </>
          ) : (
            <span className={`min-w-0 truncate ${projectMissing ? 'text-warn' : 'text-ink-3'}`}>{t('nav.noProject')}</span>
          )}
          {locked ? <IconLock size={11} className="shrink-0 text-ink-3" /> : <IconChevronDown size={12} className="shrink-0 text-ink-3" />}
        </button>

        {open && (
          <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} className="as-project-picker">
            {locked ? (
              <>
                <div className="px-2.5 pt-1 pb-1.5 text-[11.5px] leading-relaxed text-ink-3">{dir ? t('proj.lockedHint') : t('proj.lockedNone')}</div>
                {dir && showPaths && (
                  <>
                    <button className={item + ' disabled:opacity-50'} disabled={projectMissing} onClick={close(() => void window.agentswitch.sys.showInFolder(dir))}>
                      <IconFolder size={15} className="shrink-0 text-ink-2" />
                      {t('common.showInFinder')}
                    </button>
                    <button
                      className={item}
                      onClick={() => {
                        void window.agentswitch.sys.copy(dir)
                        setCopied(true)
                        setTimeout(() => {
                          setCopied(false)
                          setOpen(false)
                        }, 700)
                      }}
                    >
                      {copied ? <IconCheck size={15} className="shrink-0 text-ok" /> : <IconCopy size={15} className="shrink-0 text-ink-2" />}
                      {copied ? t('common.copied') : t('proj.copyPath')}
                    </button>
                  </>
                )}
                {onRebind && (
                  <button className={item} onClick={close(onRebind)}>
                    <IconFolder size={15} className="shrink-0 text-accent" />
                    {t('proj.rebindMenu')}
                  </button>
                )}
                <button className={item} onClick={close(() => onNewHere(dir))}>
                  <IconPlus size={15} className="shrink-0 text-accent" />
                  {dir ? t('proj.newHere') : t('proj.newNone')}
                </button>
              </>
            ) : (
              <>
                {recent.length > 0 && <div className="px-2.5 pt-1 pb-1 text-[11.5px] text-ink-3">{t('proj.recent')}</div>}
                <div className="max-h-[300px] overflow-y-auto">
                  {recent.map((p) => (
                    <button key={p} className={item + ' h-auto py-1.5'} onClick={close(() => onChange(p))} title={showPaths ? p : baseName(p)}>
                      <IconFolder size={15} className="shrink-0 text-accent" />
                      <span className="flex min-w-0 flex-1 flex-col leading-tight">
                        <span className="truncate font-medium">{baseName(p)}</span>
                        {showPaths && <span className="truncate text-[11.5px] text-ink-3">{tildePath(p)}</span>}
                      </span>
                      {p === dir && <IconCheck size={14} className="shrink-0 text-accent" />}
                    </button>
                  ))}
                </div>
                {recent.length > 0 && <div role="separator" className={menuSepCls} />}
                <button className={item} onClick={close(onPick)}>
                  <IconPlus size={15} className="shrink-0 text-ink-2" />
                  {t('proj.pickOther')}
                </button>
                <button className={item} onClick={close(() => onChange(null))}>
                  <IconX size={15} className="shrink-0 text-ink-2" />
                  <span className="min-w-0 flex-1 truncate">{t('proj.none')}</span>
                  {!dir && <IconCheck size={14} className="shrink-0 text-accent" />}
                </button>
              </>
            )}
          </AnchoredPopover>
        )}
      </div>
      {gitBranch}
    </div>
    </ProjectBarAnchorContext.Provider>
  )
}
