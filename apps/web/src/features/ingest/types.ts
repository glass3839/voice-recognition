/**
 * 搬入 API の型（設計書 §6.2 / docs/openapi.yaml）。
 *
 * 本来は OpenAPI から生成すべきもの（設計書 §6.1）。
 * 生成の仕組みを入れるまでの暫定として手書きするが、
 * **API 仕様を変えたらここも直すこと**。二重管理になっている自覚を持つ。
 */

/** 各パートに対して発行される署名付き PUT URL */
export interface PartUrl {
  readonly part_number: number
  readonly url: string
}

/** POST /ingest/multipart/start の応答 */
export interface StartUploadResponse {
  readonly upload_id: string
  /** 1パートあたりのバイト数。最終パートのみこれより小さい */
  readonly part_size: number
  /** 全パート数 */
  readonly part_count: number
  /** 最初のぶんだけ返る。足りなくなったら追加取得する */
  readonly part_urls: readonly PartUrl[]
}

/** POST /ingest/multipart/urls の応答 */
export interface MoreUrlsResponse {
  readonly part_urls: readonly PartUrl[]
}

/** POST /ingest/multipart/complete の応答 */
export interface CompleteUploadResponse {
  readonly asset_id: string
  readonly s3_key: string
}

/** 完了時に S3 へ渡す、パートごとの識別子 */
export interface CompletedPart {
  readonly part_number: number
  /** PUT の応答ヘッダから取得した値。S3 の CORS 設定に ExposeHeaders: ETag が必要 */
  readonly etag: string
}

/** API がエラー時に返す形 */
export interface ApiErrorBody {
  readonly code: string
  readonly message: string
}

export type UploadPhase =
  | 'idle'
  | 'preparing'
  | 'uploading'
  | 'completing'
  | 'done'
  | 'error'
  | 'aborted'

export interface UploadState {
  readonly phase: UploadPhase
  /** 送信済みバイト数 */
  readonly uploadedBytes: number
  readonly totalBytes: number
  /** 完了したパート数 */
  readonly completedParts: number
  readonly totalParts: number
  readonly error: string | null
  readonly result: CompleteUploadResponse | null
}
