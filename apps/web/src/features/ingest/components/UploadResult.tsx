import { AlertTriangle, CircleCheck, CircleSlash } from 'lucide-react'
import { Button } from '@/components/ui/button'

interface UploadDoneProps {
  readonly fileName: string
  readonly onUploadAnother?: () => void
}

export function UploadDone({ fileName }: UploadDoneProps) {
  return (
    <div className="flex flex-col items-center gap-4 py-6 text-center">
      <CircleCheck className="size-14 text-[var(--success)]" aria-hidden />
      <div>
        <p className="text-lg font-semibold text-foreground">アップロードが完了しました</p>
        {/* 利用者が送ったファイル名をそのまま出す（設計書 §5.5） */}
        <p className="mt-1 break-all text-sm text-muted-foreground">{fileName}</p>
      </div>
      <p className="max-w-md text-sm text-muted-foreground">このページは閉じて構いません。</p>
    </div>
  )
}

interface UploadFailedProps {
  readonly message: string
  readonly onRetry?: () => void
}

export function UploadFailed({ message, onRetry }: UploadFailedProps) {
  return (
    <div
      className="flex flex-col items-center gap-4 rounded-2xl border border-destructive/40 bg-destructive/10 px-6 py-8 text-center"
      role="alert"
    >
      <AlertTriangle className="size-10 text-destructive" aria-hidden />
      <div>
        <p className="font-semibold text-foreground">アップロードに失敗しました</p>
        <p className="mt-1.5 text-sm text-muted-foreground">{message}</p>
      </div>
      {onRetry ? (
        <Button type="button" variant="outline" onClick={onRetry}>
          もう一度試す
        </Button>
      ) : null}
    </div>
  )
}

interface UploadAbortedProps {
  readonly onRetry?: () => void
}

export function UploadAborted({ onRetry }: UploadAbortedProps) {
  return (
    <div className="flex flex-col items-center gap-4 py-6 text-center" role="status">
      <CircleSlash className="size-10 text-[var(--warning)]" aria-hidden />
      <div>
        <p className="font-semibold text-foreground">アップロードを中断しました</p>
        <p className="mt-1.5 text-sm text-muted-foreground">
          最初からやり直します。同じファイルを選び直してください。
        </p>
      </div>
      {onRetry ? (
        <Button type="button" variant="outline" onClick={onRetry}>
          やり直す
        </Button>
      ) : null}
    </div>
  )
}
