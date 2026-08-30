/**
 * 素材一覧（設計書 §5.3 / §7.3）。
 *
 * 見える範囲はサーバ側が権限で決める（§7.4）。画面側では絞り込まない。
 */
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Plus, RefreshCw } from 'lucide-react'
import { Panel } from '@/components/Panel'
import { Button } from '@/components/ui/button'
import { ApiError } from '@/lib/apiClient'
import { listAssets, type Asset, type AssetStatus } from './api'
import { AssetRow } from './components/AssetRow'
import { IngestLinkDialog } from './components/IngestLinkDialog'

/** 絞り込みの選択肢。設計書 §4.2 のステータスに対応する */
const FILTERS: readonly { value: AssetStatus | 'ALL'; label: string }[] = [
  { value: 'ALL', label: 'すべて' },
  { value: 'PENDING_FFOA', label: '本編開始位置の設定待ち' },
  { value: 'READY', label: '制作可能' },
  { value: 'PROCESSING', label: '前処理中' },
  { value: 'FAILED', label: '処理失敗' },
]

export default function AssetListPage() {
  const [assets, setAssets] = useState<readonly Asset[]>([])
  const [filter, setFilter] = useState<AssetStatus | 'ALL'>('ALL')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // 搬入待ちの素材を押したときに開く。発行画面を閉じた後の復帰経路になる
  const [selected, setSelected] = useState<Asset | null>(null)

  const load = useCallback(async (status: AssetStatus | 'ALL') => {
    setLoading(true)
    setError(null)
    try {
      const response = await listAssets(status === 'ALL' ? {} : { status })
      setAssets(response.items)
    } catch (caught) {
      setError(describeError(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(filter)
  }, [filter, load])

  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm font-medium tracking-wider text-primary uppercase">
            Subtitling Workflow
          </p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight text-foreground">素材一覧</h1>
        </div>

        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => void load(filter)}
            disabled={loading}
            aria-label="再読み込み"
          >
            <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden />
            再読み込み
          </Button>
          <Button asChild>
            <Link to="/assets/new">
              <Plus className="size-4" aria-hidden />
              素材を登録
            </Link>
          </Button>
        </div>
      </header>

      <div className="mb-6 flex flex-wrap gap-2">
        {FILTERS.map((option) => (
          <button
            key={option.value}
            type="button"
            onClick={() => setFilter(option.value)}
            aria-pressed={filter === option.value}
            className={
              filter === option.value
                ? 'rounded-full border border-primary bg-primary/15 px-4 py-1.5 text-sm font-medium text-primary'
                : 'rounded-full border border-border bg-secondary/30 px-4 py-1.5 text-sm text-muted-foreground hover:bg-secondary/50'
            }
          >
            {option.label}
          </button>
        ))}
      </div>

      <Panel className="p-6">
        {error ? (
          <div
            className="rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-foreground"
            role="alert"
          >
            {error}
          </div>
        ) : loading ? (
          <p className="py-12 text-center text-sm text-muted-foreground">読み込んでいます…</p>
        ) : assets.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm text-muted-foreground">
              {filter === 'ALL'
                ? 'まだ素材がありません。'
                : '条件に一致する素材がありません。'}
            </p>
            {filter === 'ALL' ? (
              <Button asChild variant="outline" className="mt-4">
                <Link to="/assets/new">最初の素材を登録する</Link>
              </Button>
            ) : null}
          </div>
        ) : (
          <ul className="space-y-3">
            {assets.map((asset) => (
              <AssetRow key={asset.asset_id} asset={asset} onSelect={setSelected} />
            ))}
          </ul>
        )}
      </Panel>

      <IngestLinkDialog asset={selected} onClose={() => setSelected(null)} />
    </main>
  )
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'FORBIDDEN':
        return '素材を閲覧する権限がありません。管理者にご確認ください。'
      case 'NO_SESSION':
        return 'ログインの有効期限が切れました。ページを再読み込みしてください。'
      default:
        return error.message
    }
  }
  if (error instanceof Error) return error.message
  return '不明なエラーが発生しました'
}
