import { FileVideo, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatBytes } from '@/lib/format'

interface FileSummaryProps {
  readonly file: File
  readonly onClear?: () => void
}

/**
 * 選択したファイルの表示。
 *
 * ファイル名は**利用者が選んだそのまま**を出す（設計書 §5.5）。
 * S3 側のキーは半角英数に正規化されるが、それは画面に出さない。
 * 送ったファイルと表示が食い違うと取り違えの原因になる。
 */
export function FileSummary({ file, onClear }: FileSummaryProps) {
  return (
    <div className="flex items-center gap-4 rounded-2xl border border-border bg-secondary/40 px-5 py-4">
      <FileVideo className="size-8 shrink-0 text-primary" aria-hidden />

      <div className="min-w-0 flex-1">
        {/* 長いファイル名で崩れないよう省略する。全体は title で読める */}
        <p className="truncate font-medium text-foreground" title={file.name}>
          {file.name}
        </p>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {formatBytes(file.size)}
          {file.type ? ` ・ ${file.type}` : null}
        </p>
      </div>

      {onClear ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onClear}
          aria-label="選択を解除"
          className="shrink-0"
        >
          <X className="size-4" aria-hidden />
        </Button>
      ) : null}
    </div>
  )
}
