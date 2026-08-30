/**
 * 認証の振り分けのテスト（設計書 §6.2 / §7）。
 *
 * **搬入ページを認証の内側に入れてしまう事故**を防ぐための歯止め。
 * 外部クライアントは Cognito のアカウントを持たないため、
 * ここにログインが要求されると搬入そのものが成立しなくなる。
 */
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

// Amplify の設定はテストでは不要。読み込み時に実行されるため差し替える
vi.mock('@/amplify', () => ({}))

// Authenticator が描画されたことを検出できるようにする。
// 実物はサインイン画面を出すため、テストでは目印だけ置く。
vi.mock('@aws-amplify/ui-react', () => ({
  Authenticator: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="requires-login">{children}</div>
  ),
}))

import App from '../App'

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )
}

describe('認証の振り分け', () => {
  it('搬入ページはログインを要求しない', () => {
    renderAt('/ingest/some-token')

    // Authenticator に包まれていないこと。ここが崩れると外部クライアントが使えなくなる
    expect(screen.queryByTestId('requires-login')).not.toBeInTheDocument()
    expect(screen.getByText('素材の搬入')).toBeInTheDocument()
  })

  it('管理画面はログインを要求する', async () => {
    renderAt('/assets/new')
    await waitFor(() => expect(screen.getByTestId('requires-login')).toBeInTheDocument())
  })

  it('未知のパスは管理画面へ送られ、ログインを要求する', async () => {
    renderAt('/')
    await waitFor(() => expect(screen.getByTestId('requires-login')).toBeInTheDocument())
  })
})
