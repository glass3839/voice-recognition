import { cn } from '@/lib/utils'
import type { AssetStatus } from '../api'

/**
 * 素材のステータス表示（設計書 §4.2）。
 *
 * 色で「待ち」「処理中」「完了」「失敗」を区別する。
 * 人の対応が必要な状態（PENDING_FFOA / FAILED）は目立たせる。
 */
const STYLES: Record<AssetStatus, { label: string; className: string }> = {
  AWAITING_UPLOAD: {
    label: 'アップロード待ち',
    className: 'border-border bg-secondary/50 text-muted-foreground',
  },
  UPLOADING: {
    label: 'アップロード中',
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  INGESTED: {
    label: '受領完了',
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  PROCESSING: {
    label: '前処理中',
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  PENDING_FFOA: {
    // 人の作業が必要。他と区別して目立たせる
    label: '本編開始位置の設定待ち',
    className: 'border-[var(--warning)]/50 bg-[var(--warning)]/15 text-[var(--warning)]',
  },
  READY: {
    label: '制作可能',
    className: 'border-[var(--success)]/50 bg-[var(--success)]/15 text-[var(--success)]',
  },
  FAILED: {
    label: '処理失敗',
    className: 'border-destructive/50 bg-destructive/15 text-destructive',
  },
}

export function StatusBadge({ status }: { readonly status: AssetStatus }) {
  const style = STYLES[status] ?? {
    label: status,
    className: 'border-border bg-secondary/50 text-muted-foreground',
  }
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-3 py-1 text-xs font-medium',
        style.className,
      )}
    >
      {style.label}
    </span>
  )
}
