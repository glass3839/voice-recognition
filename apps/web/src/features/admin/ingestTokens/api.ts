/**
 * 搬入トークンの発行（設計書 §6.2）。
 *
 * **Cognito 認証が必要なのはこの1点だけ**で、以降のアップロード操作は
 * ここで発行したトークンのみで行う。権限は administrators / production-managers（§7.3）。
 */
import { apiClient } from '@/lib/apiClient'

/** 搬入経路。**期限の出し分けにのみ影響し、処理内容は変えない**（設計書 §6.2） */
export type IngestMethod = 'CLIENT' | 'INTERNAL'

export interface CreateIngestTokenRequest {
  readonly client_name: string
  readonly ingest_method: IngestMethod
  readonly source_note?: string
}

export interface CreateIngestTokenResponse {
  readonly token: string
  /** 搬入ページのパス。CLIENT はメールで送り、INTERNAL はそのまま遷移する */
  readonly ingest_page_url: string
  readonly expires_at: string
  readonly asset_id: string
}

export function createIngestToken(
  body: CreateIngestTokenRequest,
): Promise<CreateIngestTokenResponse> {
  return apiClient.post<CreateIngestTokenResponse>('/ingest/tokens', body)
}
