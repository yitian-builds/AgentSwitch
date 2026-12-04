import { useId, type ReactNode } from 'react'

export function SettingsSection({ title, hint, children, className = '' }: {
  title?: ReactNode
  hint?: ReactNode
  children: ReactNode
  className?: string
}) {
  const id = useId()
  return (
    <section aria-labelledby={title ? id : undefined} className={`min-w-0 ${className}`}>
      {title && <h2 id={id} className="mb-2 px-1 text-[12px] font-medium text-ink-3">{title}</h2>}
      {hint && <p className="mb-2 px-1 text-[12px] leading-4 text-ink-3">{hint}</p>}
      {children}
    </section>
  )
}

export function SettingsCard({ children, className = '', tone = 'default' }: {
  children: ReactNode
  className?: string
  tone?: 'default' | 'danger'
}) {
  return (
    <div className={`min-w-0 divide-y divide-black/[0.06] overflow-hidden rounded-[12px] border bg-white shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:divide-white/[0.06] dark:bg-[#202227] dark:shadow-none ${
      tone === 'danger' ? 'border-danger/30' : 'border-black/[0.08] dark:border-white/[0.08]'
    } ${className}`}>
      {children}
    </div>
  )
}

export function SettingsRow({ label, hint, children, compact = false }: {
  label: ReactNode
  hint?: ReactNode
  children?: ReactNode
  compact?: boolean
}) {
  const density = hint ? 'min-h-[54px] px-4 py-3' : compact ? 'min-h-[40px] px-3.5 py-2' : 'min-h-[44px] px-4 py-2.5'
  return (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 ${density}`}>
      <div className="min-w-0 flex-[1_1_7rem] [overflow-wrap:anywhere]">
        <div className="text-[13px] leading-4 font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-4 text-ink-3">{hint}</div>}
      </div>
      {children && <div className="ml-auto flex min-w-0 max-w-full shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}

export function SettingsKbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-[24px] min-w-[24px] items-center justify-center rounded-md border border-black/[0.09] bg-[#F2F3F5] px-1.5 font-mono text-[11.5px] font-medium text-ink-2 tabular-nums shadow-[0_1px_0_rgba(0,0,0,0.06)] dark:border-white/[0.10] dark:bg-[#2A2D34] dark:shadow-[0_1px_0_rgba(0,0,0,0.35)]">
      {children}
    </kbd>
  )
}
