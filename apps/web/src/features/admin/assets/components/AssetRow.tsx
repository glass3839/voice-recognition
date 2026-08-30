import { Building2, ChevronRight, FileVideo, Mail } from 'lucide-react'
import { cn } from '@/lib/utils'
import { formatBytes } from '@/lib/format'
import type { Asset } from '../api'
import { StatusBadge } from './StatusBadge'

function formatDateTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' }).format(date)
}

interface AssetRowProps {
  readonly asset: Asset
  /** 搬入待ちの素材で押されたときに呼ばれる。他のステータスでは押せない */
  readonly onSelect?: (asset: Asset) => void
}

export function AssetRow({ asset, onSelect }: AssetRowProps) {
  const IngestIcon = asset.ingest_method === 'INTERNAL' ? Building2 : Mail
  // アップロードが済んでいれば辿る先が無い。押せることを示さない
  const actionable = asset.status === 'AWAITING_UPLOAD' && onSelect !== undefined

  const label =
    asset.ingest_method === 'INTERNAL' ? 'アップロード画面を開く' : '搬入用リンクを表示'

  return (
    <li
      className={cn(
        'rounded-2xl border border-border bg-secondary/25 p-5 transition-colors',
        actionable ? 'cursor-pointer hover:bg-secondary/50' : 'hover:bg-secondary/40',
      )}
      {...(actionable
        ? {
            role: 'button',
            tabIndex: 0,
            'aria-label': `${asset.client_name}: ${label}`,
            onClick: () => onSelect(asset),
            onKeyDown: (event: React.KeyboardEvent) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onSelect(asset)
              }
            },
          }
        : {})}
    >
      <div className="flex items-start gap-4">
        <FileVideo className="mt-0.5 size-6 shrink-0 text-primary" aria-hidden />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {/* 搬入時のファイル名をそのまま出す（設計書 §5.5）。
                S3 側のキーは正規化されているが、それは画面に出さない */}
            <p
              className="min-w-0 flex-1 truncate font-medium text-foreground"
              title={asset.original_filename ?? undefined}
            >
              {asset.original_filename ?? '（ファイル未受領）'}
            </p>
            <StatusBadge status={asset.status} />
          </div>

          <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1.5 text-sm text-muted-foreground">
            <div className="flex items-center gap-1.5">
              <IngestIcon className="size-3.5" aria-hidden />
              <dt className="sr-only">クライアント</dt>
              <dd>{asset.client_name}</dd>
            </div>

            {asset.file_size ? (
              <div>
                <dt className="sr-only">サイズ</dt>
                <dd className="tabular-nums">{formatBytes(asset.file_size)}</dd>
              </div>
            ) : null}

            <div>
              <dt className="sr-only">登録日時</dt>
              <dd className="tabular-nums">{formatDateTime(asset.created_at)}</dd>
            </div>
          </dl>

          {asset.source_note ? (
            <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{asset.source_note}</p>
          ) : null}

          {actionable ? (
            <p className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary">
              {label}
              <ChevronRight className="size-4" aria-hidden />
            </p>
          ) : null}
        </div>
      </div>
    </li>
  )
}
