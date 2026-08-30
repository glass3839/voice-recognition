/**
 * 社内ユーザー向け API のクライアント（設計書 §7）。
 *
 * 搬入・納品の一部エンドポイントと違い、こちらは **Cognito の ID トークンが必要**。
 * API Gateway 組み込みの Authorizer が署名と有効期限を検証する（§7.4）。
 *
 * トークンは Amplify が保持しているものを都度取得する。
 * 自前で保存しないこと。期限切れの判断と更新は Amplify に任せる。
 */
import { fetchAuthSession } from 'aws-amplify/auth'

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

function apiBase(): string {
  const base = import.meta.env.VITE_API_ENDPOINT
  if (!base) {
    throw new Error(
      '.env.development.local に VITE_API_ENDPOINT がありません。' +
        'pnpm sync:env -- --env dev --profile <名前> を実行してください',
    )
  }
  return base.replace(/\/$/, '')
}

async function idToken(): Promise<string> {
  const session = await fetchAuthSession()
  const token = session.tokens?.idToken?.toString()
  if (!token) {
    // Authenticator の内側にいれば通常は起きない。
    // 起きた場合はセッション切れなので、そう伝える。
    throw new ApiError(401, 'NO_SESSION', 'ログインの有効期限が切れました。再度ログインしてください。')
  }
  return token
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await idToken()}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    if (error instanceof ApiError) throw error
    // fetch のネットワーク失敗は "Failed to fetch" としか出ないため置き換える
    throw new ApiError(0, 'NETWORK', 'サーバーに接続できませんでした。通信環境を確認してください。')
  }

  if (response.status === 204) return undefined as T

  if (!response.ok) {
    const detail = (await response.json().catch(() => null)) as
      | { code?: string; message?: string }
      | null
    throw new ApiError(
      response.status,
      detail?.code ?? 'UNKNOWN',
      detail?.message ?? `リクエストが失敗しました（HTTP ${response.status}）`,
    )
  }
  return (await response.json()) as T
}

export const apiClient = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
}
