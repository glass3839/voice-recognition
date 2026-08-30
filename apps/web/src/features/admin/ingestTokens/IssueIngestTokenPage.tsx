/**
 * 搬入トークンの発行画面（設計書 §6.2）。
 *
 * 外部クライアント搬入と内部ユーザー搬入で**経路を分けない**。
 * どちらもここでトークンを発行し、同じ搬入画面を使う。
 * 違いは「リンクをメールで送るか、自分で開くか」だけ。
 *
 * 権限: administrators / production-managers（設計書 §7.3）
 */
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { Panel, PanelHeader } from '@/components/Panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ApiError } from '@/lib/apiClient'
import { createIngestToken, type CreateIngestTokenResponse, type IngestMethod } from './api'
import { IssuedToken } from './components/IssuedToken'
import { MethodSelector } from './components/MethodSelector'

export default function IssueIngestTokenPage() {
  const navigate = useNavigate()

  const [clientName, setClientName] = useState('')
  const [method, setMethod] = useState<IngestMethod>('CLIENT')
  const [sourceNote, setSourceNote] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [issued, setIssued] = useState<CreateIngestTokenResponse | null>(null)

  const submit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault()
      setError(null)
      setSubmitting(true)
      try {
        const response = await createIngestToken({
          client_name: clientName.trim(),
          ingest_method: method,
          source_note: sourceNote.trim() || undefined,
        })
        setIssued(response)
      } catch (caught) {
        setError(describeError(caught))
      } finally {
        setSubmitting(false)
      }
    },
    [clientName, method, sourceNote],
  )

  const reset = useCallback(() => {
    setIssued(null)
    setClientName('')
    setSourceNote('')
    setError(null)
  }, [])

  return (
    <main className="mx-auto w-full max-w-2xl px-6 py-12">
      <header className="mb-8">
        <Link
          to="/assets"
          className="text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          ← 素材一覧へ戻る
        </Link>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight text-foreground">素材の登録</h1>
      </header>

      <Panel>
        {issued ? (
          <>
            <PanelHeader title="発行しました" />
            <IssuedToken
              issued={issued}
              method={method}
              onOpenIngestPage={() => navigate(issued.ingest_page_url)}
              onIssueAnother={reset}
            />
          </>
        ) : (
          <>
            <PanelHeader
              title="搬入用リンクの発行"
              description="素材を受け取るためのリンクを作ります。外部クライアントにも社内でも同じ手順です。"
            />

            <form onSubmit={submit} className="space-y-6">
              <div className="space-y-2">
                <Label htmlFor="client_name">クライアント名</Label>
                <Input
                  id="client_name"
                  value={clientName}
                  onChange={(event) => setClientName(event.target.value)}
                  placeholder="クライアント名"
                  required
                  disabled={submitting}
                />
              </div>

              <MethodSelector value={method} onChange={setMethod} disabled={submitting} />

              <div className="space-y-2">
                <Label htmlFor="source_note">メモ（任意）</Label>
                <Textarea
                  id="source_note"
                  value={sourceNote}
                  onChange={(event) => setSourceNote(event.target.value)}
                  placeholder="メールの送信元、受領日時、案件番号など"
                  rows={3}
                  disabled={submitting}
                />
                <p className="text-xs text-muted-foreground">
                  後から素材の出所をたどるための記録です。
                </p>
              </div>

              {error ? (
                <div
                  className="rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-foreground"
                  role="alert"
                >
                  {error}
                </div>
              ) : null}

              <div className="flex justify-end">
                <Button type="submit" size="lg" disabled={submitting || clientName.trim() === ''}>
                  {submitting ? '発行中…' : '搬入用リンクを発行'}
                </Button>
              </div>
            </form>
          </>
        )}
      </Panel>
    </main>
  )
}

/** 利用者が次に何をすべきか分かる文言にする */
function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'FORBIDDEN':
        return 'この操作を行う権限がありません。管理者にご確認ください。'
      case 'NO_SESSION':
        return 'ログインの有効期限が切れました。ページを再読み込みしてログインし直してください。'
      default:
        return error.message
    }
  }
  if (error instanceof Error) return error.message
  return '不明なエラーが発生しました'
}
