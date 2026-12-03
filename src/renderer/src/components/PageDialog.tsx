import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useAppActions, useAppDrawer, useAppLayout } from '../state/AppContext'
import { t } from '../state/i18n'
import { useDrawerLayout } from './DebugDrawer'
import { SheetCloseButton, WorkspaceSheetModal } from './WorkspaceSheetModal'

const UsagePage = lazy(() => import('../pages/UsagePage').then((m) => ({ default: m.UsagePage })))
const EnginesPage = lazy(() => import('../pages/EnginesPage').then((m) => ({ default: m.EnginesPage })))

/**
 * 用量限额 / 模型引擎 as centred dialogs over the chat (like Settings): the conversation keeps
 * its scroll and draft. The scrim covers the whole window; the terminal drawer is lifted above
 * it (see DebugDrawer) so it stays usable (install / login), and the sheet centres above it.
 */
export function PageDialog() {
  const { page } = useAppLayout()
  const { navigate } = useAppActions()
  const { drawer } = useAppDrawer()
  const { height: drawerHeight } = useDrawerLayout()
  const open = page !== 'workbench'
  const [shown, setShown] = useState<Exclude<typeof page, 'workbench'> | null>(open ? page : null)
  useEffect(() => {
    if (page !== 'workbench') setShown(page)
  }, [page])
  const close = () => navigate('workbench')
  const which = open ? page : shown
  if (!which) return null
  return (
    <WorkspaceSheetModal
      size="lg"
      open={open}
      onClose={close}
      bottomOffset={drawer.open ? drawerHeight : 0}
      ariaLabel={t(which === 'usage' ? 'usage.title' : 'eng.title')}
    >
      <Suspense fallback={null}>
        {which === 'usage' ? <UsagePage onClose={close} /> : <EnginesPage onClose={close} />}
      </Suspense>
    </WorkspaceSheetModal>
  )
}

/** Fixed dialog header: title, description, actions and ×. */
export function DialogHeader({ title, desc, actions, onClose }: { title: string; desc: string; actions?: ReactNode; onClose: () => void }) {
  return (
    <header className="flex shrink-0 items-center gap-3 border-b border-hairline pt-4 pr-3 pb-3 pl-8">
      <div className="min-w-0 flex-1">
        <h1 className="text-[22px] leading-tight font-semibold tracking-tight text-ink">{title}</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-3">{desc}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {actions}
        <SheetCloseButton onClick={onClose} />
      </div>
    </header>
  )
}
