import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IngestLinkField } from '../../components/IngestLinkField'
import type { CreateIngestTokenResponse, IngestMethod } from '../api'

interface IssuedTokenProps {
  readonly issued: CreateIngestTokenResponse
  readonly method: IngestMethod
  readonly onOpenIngestPage: () => void
  readonly onIssueAnother: () => void
}

function formatExpiry(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('ja-JP', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

/**
 * 発行後の表示（設計書 §6.2）。
 *
 * 経路によって**次の行動だけ**が変わる。
 *   CLIENT   → リンクをコピーしてメールで送る
 *   INTERNAL → そのまま搬入画面へ進む（利用者はトークンを意識しない）
 */
export function IssuedToken({
  issued,
  method,
  onOpenIngestPage,
  onIssueAnother,
}: IssuedTokenProps) {
  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-primary/40 bg-primary/10 p-5">
        <p className="text-sm font-medium text-foreground">搬入用リンクを発行しました</p>
        <p className="mt-1 text-xs text-muted-foreground">
          有効期限 {formatExpiry(issued.expires_at)} まで
        </p>
      </div>

      {method === 'CLIENT' ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            このリンクをクライアントへメールで送付してください。
            リンクを開いた人がアップロードできます。
          </p>
          <IngestLinkField token={issued.token} />
          <p className="text-xs text-muted-foreground">
            リンクは 1 回のアップロードで使えなくなります。
            この画面を閉じても、素材一覧から辿り直せます。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            続けてファイルをアップロードします。
          </p>
          <Button type="button" size="lg" onClick={onOpenIngestPage} className="w-full sm:w-auto">
            搬入画面へ進む <ArrowRight className="size-4" aria-hidden />
          </Button>
        </div>
      )}

      <div className="border-t border-border pt-4">
        <Button type="button" variant="ghost" onClick={onIssueAnother}>
          別の素材を登録する
        </Button>
      </div>
    </div>
  )
}
