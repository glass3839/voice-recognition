import { formatBytes, formatDuration, formatPercent } from '@/lib/format'
import type { UploadState } from '../types'

interface UploadProgressProps {
  readonly state: UploadState
  readonly remainingSeconds: number | null
}

/**
 * アップロードの進捗。
 *
 * 数十GBの送信は数時間に及ぶため、「動いている」ことが分かる情報を全て出す。
 * 割合だけだと、大きなファイルでは長時間ほとんど数字が変わらず不安になる。
 */
export function UploadProgress({ state, remainingSeconds }: UploadProgressProps) {
  const ratio = state.totalBytes > 0 ? state.uploadedBytes / state.totalBytes : 0

  return (
    <div className="space-y-4" aria-live="polite">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-sm text-muted-foreground">
          {state.phase === 'preparing' ? 'アップロードの準備中' : null}
          {state.phase === 'uploading' ? '送信中' : null}
          {state.phase === 'completing' ? '結合処理中' : null}
        </span>
        <span className="font-mono text-2xl font-semibold tabular-nums text-primary">
          {formatPercent(ratio)}
        </span>
      </div>

      {/* 進捗バー。role で支援技術にも値を伝える */}
      <div
        className="h-2.5 w-full overflow-hidden rounded-full bg-secondary"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(ratio * 100)}
        aria-label="アップロードの進捗"
      >
        <div
          className="h-full rounded-full bg-primary shadow-[0_0_14px_rgba(34,211,238,0.45)] transition-[width] duration-300"
          style={{ width: `${Math.min(ratio * 100, 100)}%` }}
        />
      </div>

      <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">送信済み</dt>
          <dd className="mt-0.5 font-mono tabular-nums text-foreground">
            {formatBytes(state.uploadedBytes)}
            <span className="text-muted-foreground"> / {formatBytes(state.totalBytes)}</span>
          </dd>
        </div>

        <div>
          <dt className="text-muted-foreground">完了パート</dt>
          <dd className="mt-0.5 font-mono tabular-nums text-foreground">
            {state.completedParts}
            <span className="text-muted-foreground"> / {state.totalParts || '—'}</span>
          </dd>
        </div>

        <div>
          <dt className="text-muted-foreground">残り時間</dt>
          <dd className="mt-0.5 font-mono tabular-nums text-foreground">
            {remainingSeconds === null ? '算出中' : formatDuration(remainingSeconds)}
          </dd>
        </div>
      </dl>

      <p className="text-xs text-muted-foreground">
        ファイルは分割して送信されます。画面を閉じると中断されるため、完了までこのページを開いたままにしてください。
      </p>
    </div>
  )
}
