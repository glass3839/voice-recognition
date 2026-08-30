/**
 * 素材一覧（設計書 §5.3 / §7.3）。
 *
 * 権限によって見える範囲が変わる。字幕制作者は担当案件の素材のみ。
 * その判定はサーバ側で行う（§7.4 の2段目）。画面側では制御しない。
 */
import { apiClient } from '@/lib/apiClient'

/** 素材のステータス（設計書 §4.2） */
export type AssetStatus =
  | 'AWAITING_UPLOAD'
  | 'UPLOADING'
  | 'INGESTED'
  | 'PROCESSING'
  | 'PENDING_FFOA'
  | 'READY'
  | 'FAILED'

export interface Asset {
  readonly asset_id: string
  readonly client_name: string
  /** 搬入時のファイル名。**画面にはこれを出す**（設計書 §5.5） */
  readonly original_filename?: string
  readonly status: AssetStatus
  readonly ingest_method?: 'CLIENT' | 'INTERNAL'
  readonly source_note?: string
  readonly file_size?: number
  readonly content_type?: string
  readonly duration_frames?: number
  readonly ffoa_frame?: number | null
  readonly created_at?: string
  readonly uploaded_at?: string
  /**
   * 搬入用トークン。**status が AWAITING_UPLOAD のときだけ返る。**
   *
   * 発行画面を閉じた後でも一覧から搬入用リンクを辿れるようにするためのもの。
   * アップロードが済むと使用済みになり、返らなくなる。
   */
  readonly ingest_token?: string
  readonly ingest_token_expires_at?: string
}

export interface AssetList {
  readonly items: readonly Asset[]
  readonly next_cursor: string | null
}

export function listAssets(params: { status?: AssetStatus; clientName?: string } = {}) {
  const query = new URLSearchParams()
  if (params.status) query.set('status', params.status)
  if (params.clientName) query.set('client_name', params.clientName)
  const suffix = query.size > 0 ? `?${query.toString()}` : ''
  return apiClient.get<AssetList>(`/assets${suffix}`)
}
