import { Building2, Mail } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { IngestMethod } from '../api'

interface MethodSelectorProps {
  readonly value: IngestMethod
  readonly onChange: (method: IngestMethod) => void
  readonly disabled?: boolean
}

/**
 * 搬入経路の選択（設計書 §6.2）。
 *
 * **選んでも処理内容は変わらない。**変わるのはトークンの有効期限と、
 * 発行後に「メールで送るか」「そのまま自分で開くか」だけ。
 * 利用者が誤解しないよう、その旨を画面にも書く。
 */
const OPTIONS: readonly {
  value: IngestMethod
  label: string
  detail: string
  icon: typeof Mail
}[] = [
  {
    value: 'CLIENT',
    label: '外部クライアントへ依頼',
    detail: '発行したリンクをメールで送付します（有効期限 72 時間）',
    icon: Mail,
  },
  {
    value: 'INTERNAL',
    label: '自分でアップロード',
    detail: '発行後そのまま搬入画面へ進みます（有効期限 24 時間）',
    icon: Building2,
  },
]

export function MethodSelector({ value, onChange, disabled = false }: MethodSelectorProps) {
  return (
    <fieldset disabled={disabled} className="space-y-3">
      <legend className="mb-3 text-sm font-medium text-foreground">搬入方法</legend>

      <div className="grid gap-3 sm:grid-cols-2">
        {OPTIONS.map((option) => {
          const Icon = option.icon
          const selected = value === option.value
          return (
            <label
              key={option.value}
              className={cn(
                'flex cursor-pointer gap-3 rounded-2xl border p-4 transition-colors',
                selected
                  ? 'border-primary bg-primary/10'
                  : 'border-border bg-secondary/30 hover:bg-secondary/50',
                disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <input
                type="radio"
                name="ingest_method"
                value={option.value}
                checked={selected}
                onChange={() => onChange(option.value)}
                className="sr-only"
              />
              <Icon
                className={cn('mt-0.5 size-5 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')}
                aria-hidden
              />
              <div>
                <p className="font-medium text-foreground">{option.label}</p>
                <p className="mt-1 text-xs text-muted-foreground">{option.detail}</p>
              </div>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}
