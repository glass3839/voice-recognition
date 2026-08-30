import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/apiClient'
import * as api from '../api'
import AssetListPage from '../AssetListPage'

const ASSETS: api.Asset[] = [
  {
    asset_id: 'a1',
    client_name: 'A社',
    original_filename: '番組A_本編（完パケ）.mxf',
    status: 'PENDING_FFOA',
    ingest_method: 'CLIENT',
    file_size: 25_769_803_776, // 24 GiB
    created_at: '2026-08-02T01:00:00Z',
    source_note: 'メールで受領',
  },
  {
    asset_id: 'a2',
    client_name: 'B社',
    original_filename: '番組B.mov',
    status: 'READY',
    ingest_method: 'INTERNAL',
    created_at: '2026-08-01T01:00:00Z',
  },
  // 搬入待ち。外部クライアント向け
  {
    asset_id: 'a3',
    client_name: 'C社',
    status: 'AWAITING_UPLOAD',
    ingest_method: 'CLIENT',
    ingest_token: 'tok-client',
    ingest_token_expires_at: '2026-08-05T00:00:00Z',
    created_at: '2026-07-31T01:00:00Z',
  },
  // 搬入待ち。社内向け
  {
    asset_id: 'a4',
    client_name: 'D社',
    status: 'AWAITING_UPLOAD',
    ingest_method: 'INTERNAL',
    ingest_token: 'tok-internal',
    created_at: '2026-07-30T01:00:00Z',
  },
]

function renderPage() {
  return render(
    <MemoryRouter>
      <AssetListPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('素材一覧', () => {
  it('取得した素材を表示する', async () => {
    vi.spyOn(api, 'listAssets').mockResolvedValue({ items: ASSETS, next_cursor: null })
    renderPage()

    // 搬入時のファイル名をそのまま出す（設計書 §5.5）
    await waitFor(() =>
      expect(screen.getByText('番組A_本編（完パケ）.mxf')).toBeInTheDocument(),
    )
    expect(screen.getByText('番組B.mov')).toBeInTheDocument()
    expect(screen.getByText('A社')).toBeInTheDocument()
  })

  it('ステータスを日本語で示す', async () => {
    vi.spyOn(api, 'listAssets').mockResolvedValue({ items: ASSETS, next_cursor: null })
    renderPage()

    // フィルタのボタンと重複するため、バッジ側を件数で確認する
    await waitFor(() =>
      expect(screen.getAllByText('本編開始位置の設定待ち').length).toBeGreaterThan(1),
    )
    expect(screen.getAllByText('制作可能').length).toBeGreaterThan(1)
  })

  it('サイズを読みやすい単位で出す', async () => {
    vi.spyOn(api, 'listAssets').mockResolvedValue({ items: ASSETS, next_cursor: null })
    renderPage()
    await waitFor(() => expect(screen.getByText('24.0 GB')).toBeInTheDocument())
  })

  it('絞り込むとその条件で取得し直す', async () => {
    const user = userEvent.setup()
    const list = vi.spyOn(api, 'listAssets').mockResolvedValue({ items: [], next_cursor: null })
    renderPage()

    await waitFor(() => expect(list).toHaveBeenCalledWith({}))
    await user.click(screen.getByRole('button', { name: '制作可能' }))
    await waitFor(() => expect(list).toHaveBeenCalledWith({ status: 'READY' }))
  })

  it('素材が無いときは登録への導線を出す', async () => {
    vi.spyOn(api, 'listAssets').mockResolvedValue({ items: [], next_cursor: null })
    renderPage()
    await waitFor(() => expect(screen.getByText('まだ素材がありません。')).toBeInTheDocument())
    expect(screen.getByRole('link', { name: '最初の素材を登録する' })).toBeInTheDocument()
  })

  it('権限が無い場合は理由が分かる文言を出す', async () => {
    vi.spyOn(api, 'listAssets').mockRejectedValue(
      new ApiError(403, 'FORBIDDEN', 'この操作を行う権限がありません'),
    )
    renderPage()
    await waitFor(() =>
      expect(screen.getByText(/管理者にご確認ください/)).toBeInTheDocument(),
    )
  })
})


describe('搬入待ちの素材から搬入用リンクを辿る', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listAssets').mockResolvedValue({ items: ASSETS, next_cursor: null })
  })

  it('アップロード済みの素材は押せない', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('番組B.mov')).toBeInTheDocument())
    // 押せる行にだけ案内を出す
    expect(screen.queryByRole('button', { name: /B社/ })).not.toBeInTheDocument()
  })

  it('外部クライアント向けはリンクを表示する', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(screen.getByRole('button', { name: /C社/ })).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /C社/ }))

    const link = (await screen.findByRole('textbox', { name: '搬入用リンク' })) as HTMLInputElement
    expect(link.value).toMatch(/\/ingest\/tok-client$/)
    // 社内向けの導線は出さない
    expect(screen.queryByRole('button', { name: /搬入画面へ進む/ })).not.toBeInTheDocument()
  })

  it('社内向けは搬入画面への導線を出す', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(screen.getByRole('button', { name: /D社/ })).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /D社/ }))

    expect(await screen.findByRole('button', { name: /搬入画面へ進む/ })).toBeInTheDocument()
    // 利用者はトークンを意識しない
    expect(screen.queryByRole('textbox', { name: '搬入用リンク' })).not.toBeInTheDocument()
  })

  it('経路によって行の案内文が変わる', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('搬入用リンクを表示')).toBeInTheDocument())
    expect(screen.getByText('アップロード画面を開く')).toBeInTheDocument()
  })
})
