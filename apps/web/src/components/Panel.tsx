import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface PanelProps {
  readonly children: ReactNode
  readonly className?: string
}

/**
 * 画面の基本ブロック。
 *
 * 半透明の面にぼかしをかけ、背景の光がうっすら透ける作りにしている。
 */
export function Panel({ children, className }: PanelProps) {
  return (
    <section
      className={cn(
        'rounded-3xl border border-border bg-card/85 p-8 shadow-[0_12px_40px_rgba(0,0,0,0.25)] backdrop-blur-xl',
        className,
      )}
    >
      {children}
    </section>
  )
}

interface PanelHeaderProps {
  readonly title: string
  readonly description?: string
}

export function PanelHeader({ title, description }: PanelHeaderProps) {
  return (
    <header className="mb-6">
      <h2 className="text-xl font-semibold tracking-tight text-foreground">{title}</h2>
      {description ? <p className="mt-1.5 text-sm text-muted-foreground">{description}</p> : null}
    </header>
  )
}
