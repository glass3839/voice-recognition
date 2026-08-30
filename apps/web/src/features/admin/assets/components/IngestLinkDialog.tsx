import { useNavigate } from 'react-router'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { IngestLinkField } from '../../components/IngestLinkField'
import type { Asset } from '../api'

interface IngestLinkDialogProps {
  readonly asset: Asset | null
  readonly onClose: () => void
}

function formatExpiry(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

/**
 * 搬入待ちの素材から搬入用リンクを辿る（設計書 §6.2）。
 *
 * 発行直後の画面を閉じてしまっても、ここから再発行せずに済ませられる。
 * 経路によって出すものが変わるのは発行画面と同じ考え方で、
 *   CLIENT   → メールで送るためのリンク
 *   INTERNAL → 搬入画面への導線（利用者はトークンを意識しない）
 */
export function IngestLinkDialog({ asset, onClose }: IngestLinkDialogProps) {
  const navigate = useNavigate()
  const token = asset?.ingest_token
  const isInternal = asset?.ingest_method === 'INTERNAL'

  return (
    <Dialog open={asset !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          {/* 見出しは「次に何をするか」を示す。入力欄のラベルと同じ文言にすると、
              どちらを指しているのか支援技術からも人からも区別しづらくなる */}
          <DialogTitle>
            {isInternal ? 'ファイルをアップロード' : 'クライアントへリンクを共有'}
          </DialogTitle>
          <DialogDescription>
            {asset?.client_name}
            {asset?.ingest_token_expires_at
              ? ` ・ 有効期限 ${formatExpiry(asset.ingest_token_expires_at)} まで`
              : null}
          </DialogDescription>
        </DialogHeader>

        {token === undefined ? (
          // 一覧に載る前に発行された素材や、期限切れで消えたトークンはここに来る
          <p className="text-sm text-muted-foreground">
            搬入用リンクが見つかりません。素材を登録し直してください。
          </p>
        ) : isInternal ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">続けてファイルをアップロードします。</p>
            <Button
              type="button"
              size="lg"
              className="w-full"
              onClick={() => navigate(`/ingest/${token}`)}
            >
              搬入画面へ進む <ArrowRight className="size-4" aria-hidden />
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              このリンクをクライアントへメールで送付してください。
            </p>
            <IngestLinkField token={token} />
            <p className="text-xs text-muted-foreground">
              リンクは 1 回のアップロードで使えなくなります。
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
