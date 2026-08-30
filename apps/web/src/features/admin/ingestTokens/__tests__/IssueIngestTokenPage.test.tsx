/**
 * 搬入トークン発行画面のテスト（設計書 §6.2）。
 *
 * 経路によって変わるのは**次の行動だけ**で、処理は同じであることを確認する。
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { ApiError } from '@/lib/apiClient'
import IssueIngestTokenPage from '../IssueIngestTokenPage'

const ISSUED = {
  token: 'tok-abcdef',
  ingest_page_url: '/ingest/tok-abcdef',
  expires_at: '2026-08-05T02:00:00Z',
  asset_id: 'asset_1',
}

function renderPage() {
  return render(
    <MemoryRouter>
      <IssueIngestTokenPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('搬入トークンの発行', () => {
  it('クライアント名が空のうちは発行できない', () => {
    renderPage()
    expect(screen.getByRole('button', { name: '搬入用リンクを発行' })).toBeDisabled()
  })

  it('既定は外部クライアント向けで、期限の違いを画面に示す', () => {
    renderPage()
    expect(screen.getByText(/有効期限 72 時間/)).toBeInTheDocument()
    expect(screen.getByText(/有効期限 24 時間/)).toBeInTheDocument()
  })

  it('入力内容がそのまま API に渡る', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createIngestToken').mockResolvedValue(ISSUED)
    renderPage()

    await user.type(screen.getByLabelText('クライアント名'), '〇〇テレビ')
    await user.type(screen.getByLabelText('メモ（任意）'), 'メールで受領')
    await user.click(screen.getByRole('button', { name: '搬入用リンクを発行' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create).toHaveBeenCalledWith({
      client_name: '〇〇テレビ',
      ingest_method: 'CLIENT',
      source_note: 'メールで受領',
    })
  })

  it('外部クライアント向けではコピー用のリンクを表示する', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createIngestToken').mockResolvedValue(ISSUED)
    renderPage()

    await user.type(screen.getByLabelText('クライアント名'), 'A社')
    await user.click(screen.getByRole('button', { name: '搬入用リンクを発行' }))

    await waitFor(() => expect(screen.getByText('搬入用リンクを発行しました')).toBeInTheDocument())
    // メールに貼れるよう絶対 URL にする
    const link = screen.getByLabelText('搬入用リンク') as HTMLInputElement
    expect(link.value).toMatch(/^https?:\/\/.+\/ingest\/tok-abcdef$/)
    // 内部搬入用の導線は出さない
    expect(screen.queryByRole('button', { name: /搬入画面へ進む/ })).not.toBeInTheDocument()
  })

  it('自分でアップロードを選ぶと搬入画面への導線を出す', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createIngestToken').mockResolvedValue(ISSUED)
    renderPage()

    await user.type(screen.getByLabelText('クライアント名'), '社内素材')
    await user.click(screen.getByText('自分でアップロード'))
    await user.click(screen.getByRole('button', { name: '搬入用リンクを発行' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create.mock.calls[0][0].ingest_method).toBe('INTERNAL')

    // 利用者はトークンを意識しない。リンクのコピー欄は出さない
    expect(screen.getByRole('button', { name: /搬入画面へ進む/ })).toBeInTheDocument()
    expect(screen.queryByLabelText('搬入用リンク')).not.toBeInTheDocument()
  })

  it('権限が無い場合は理由が分かる文言を出す', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createIngestToken').mockRejectedValue(
      new ApiError(403, 'FORBIDDEN', 'この操作を行う権限がありません'),
    )
    renderPage()

    await user.type(screen.getByLabelText('クライアント名'), 'A社')
    await user.click(screen.getByRole('button', { name: '搬入用リンクを発行' }))

    await waitFor(() =>
      expect(screen.getByText(/管理者にご確認ください/)).toBeInTheDocument(),
    )
  })

  it('メモが空なら送らない', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createIngestToken').mockResolvedValue(ISSUED)
    renderPage()

    await user.type(screen.getByLabelText('クライアント名'), '  A社  ')
    await user.click(screen.getByRole('button', { name: '搬入用リンクを発行' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    // 前後の空白は落とす
    expect(create.mock.calls[0][0].client_name).toBe('A社')
    expect(create.mock.calls[0][0].source_note).toBeUndefined()
  })
})
