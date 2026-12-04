import type { ReactNode } from 'react'

export function ComposerToolbar({ driverPicker, quotaDot, modelCapsule, quickSkills, addMenu, children }: {
  driverPicker: ReactNode
  quotaDot: ReactNode
  modelCapsule: ReactNode
  quickSkills: ReactNode
  addMenu: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-0.5 px-2.5 whitespace-nowrap pt-1 pb-3 @min-[560px]/chat-pane:gap-1 @min-[560px]/chat-pane:px-3">
      {driverPicker}
      {quotaDot}
      {modelCapsule}
      {quickSkills}
      {addMenu}
      {children}
    </div>
  )
}
