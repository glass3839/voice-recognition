/**
 * 搬入ページの画面テスト（設計書 §6.2）。
 *
 * 中核のアップロード制御は upload.test.ts で検証済み。
 * ここでは画面の状態遷移と、利用者に見える文言を確認する。
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import IngestPage from '../IngestPage'

const MiB = 1024 * 1024

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/ingest/:token" element={<IngestPage />} />
        <Route path="*" element={<IngestPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function makeFile(sizeBytes: number, name = '番組A_本編.mxf'): File {
  return new File([new Uint8Array(sizeBytes)], name, { type: 'application/mxf' })
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('搬入ページ', () => {
  it('トークンが無い URL ではエラーを表示する', () => {
    renderAt('/ingest')
    expect(screen.getByText(/搬入用のリンクが正しくありません/)).toBeInTheDocument()
  })

  it('初期状態ではファイル選択を促し、開始ボタンは押せない', () => {
    renderAt('/ingest/tok-1')
    expect(screen.getByText('ファイルをここにドロップ')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'アップロードを開始' })).toBeDisabled()
  })

  it('ファイルを選ぶと元のファイル名とサイズを表示する', async () => {
    const user = userEvent.setup()
    const { container } = renderAt('/ingest/tok-1')

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, makeFile(20 * MiB))

    // 元のファイル名をそのまま出す（設計書 §5.5）
    expect(screen.getByText('番組A_本編.mxf')).toBeInTheDocument()
    expect(screen.getByText(/20\.0 MB/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'アップロードを開始' })).toBeEnabled()
  })

  it('アップロードが完了すると完了表示になる', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'startUpload').mockResolvedValue({
      upload_id: 'u1',
      part_size: 8 * MiB,
      part_count: 1,
      part_urls: [{ part_number: 1, url: 'https://s3.example/1' }],
    })
    vi.spyOn(api, 'uploadPart').mockResolvedValue('"etag-1"')
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ asset_id: 'a1', s3_key: 'k' })

    const { container } = renderAt('/ingest/tok-1')
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, makeFile(5 * MiB))
    await user.click(screen.getByRole('button', { name: 'アップロードを開始' }))

    await waitFor(() =>
      expect(screen.getByText('アップロードが完了しました')).toBeInTheDocument(),
    )
  })

  it('期限切れトークンでは再発行を促す文言を出す', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'startUpload').mockRejectedValue(
      new api.IngestApiError(410, 'TOKEN_EXPIRED', '期限切れ'),
    )

    const { container } = renderAt('/ingest/tok-1')
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, makeFile(5 * MiB))
    await user.click(screen.getByRole('button', { name: 'アップロードを開始' }))

    await waitFor(() =>
      expect(screen.getByText(/有効期限が切れています/)).toBeInTheDocument(),
    )
    // 利用者が次に取るべき行動を示す
    expect(screen.getByText(/再発行を依頼/)).toBeInTheDocument()
  })

  it('ETag が読めない場合は原因を示す', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'startUpload').mockResolvedValue({
      upload_id: 'u1',
      part_size: 8 * MiB,
      part_count: 1,
      part_urls: [{ part_number: 1, url: 'https://s3.example/1' }],
    })
    vi.spyOn(api, 'uploadPart').mockRejectedValue(
      new Error('ETag を取得できませんでした。S3 の CORS 設定で ExposeHeaders に ETag が含まれているか確認してください'),
    )

    const { container } = renderAt('/ingest/tok-1')
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, makeFile(5 * MiB))
    await user.click(screen.getByRole('button', { name: 'アップロードを開始' }))

    await waitFor(() => expect(screen.getByText(/ExposeHeaders/)).toBeInTheDocument())
  })

  it('通信エラーは原因が分かる文言に置き換える', async () => {
    const user = userEvent.setup()
    // fetch のネットワーク失敗は "Failed to fetch" としか出ないため、
    // そのまま見せずに次の行動が分かる文言にする
    vi.spyOn(api, 'startUpload').mockRejectedValue(new TypeError('Failed to fetch'))

    const { container } = renderAt('/ingest/tok-1')
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, makeFile(5 * MiB))
    await user.click(screen.getByRole('button', { name: 'アップロードを開始' }))

    await waitFor(() =>
      expect(screen.getByText(/サーバーに接続できませんでした/)).toBeInTheDocument(),
    )
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
  })
})
