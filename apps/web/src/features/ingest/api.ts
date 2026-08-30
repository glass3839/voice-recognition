/**
 * 搬入 API のクライアント（設計書 §6.2）。
 *
 * これらのエンドポイントは **Cognito 認証を通さない**。
 * 外部クライアントはアカウントを持たないため、搬入トークンが唯一の資格情報になる。
 *
 * **トークンは URL に載せず、必ず X-Ingest-Token ヘッダで送ること。**
 * パスに置くとアクセスログ・メトリクス・エラー報告に平文で残る。
 */

import type {
  ApiErrorBody,
  CompletedPart,
  CompleteUploadResponse,
  MoreUrlsResponse,
  StartUploadResponse,
} from './types'

const TOKEN_HEADER = 'X-Ingest-Token'

export class IngestApiError extends Error {
  // tsconfig の erasableSyntaxOnly が有効なため、
  // コンストラクタ引数にそのまま readonly を付ける記法は使えない。
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'IngestApiError'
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

async function post<T>(path: string, token: string, body: unknown): Promise<T> {
  const response = await fetch(`${apiBase()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    // サーバが JSON を返せない場合（502 など）もあるため、失敗しても落とさない
    const detail = (await response.json().catch(() => null)) as ApiErrorBody | null
    throw new IngestApiError(
      response.status,
      detail?.code ?? 'UNKNOWN',
      detail?.message ?? `リクエストが失敗しました（HTTP ${response.status}）`,
    )
  }
  return (await response.json()) as T
}

export function startUpload(
  token: string,
  file: { name: string; type: string; size: number },
): Promise<StartUploadResponse> {
  return post<StartUploadResponse>('/ingest/multipart/start', token, {
    filename: file.name,
    // ブラウザが種類を判別できない場合がある。その場合は汎用の型で送る
    content_type: file.type || 'application/octet-stream',
    file_size: file.size,
  })
}

export function fetchMoreUrls(
  token: string,
  uploadId: string,
  partNumbers: readonly number[],
): Promise<MoreUrlsResponse> {
  return post<MoreUrlsResponse>('/ingest/multipart/urls', token, {
    upload_id: uploadId,
    part_numbers: partNumbers,
  })
}

export function completeUpload(
  token: string,
  uploadId: string,
  parts: readonly CompletedPart[],
): Promise<CompleteUploadResponse> {
  return post<CompleteUploadResponse>('/ingest/multipart/complete', token, {
    upload_id: uploadId,
    parts,
  })
}

/**
 * 署名付き URL へ 1 パートを送る。**API を経由せず S3 へ直接送る。**
 *
 * XMLHttpRequest を使うのは、fetch では送信の進捗を取れないため。
 * 数十GBのアップロードで進捗が出ないのは実用に耐えない。
 */
export function uploadPart(
  url: string,
  body: Blob,
  options: { signal?: AbortSignal; onProgress?: (loadedBytes: number) => void } = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('PUT', url, true)

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded)
    }

    request.onload = () => {
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(`パートの送信に失敗しました（HTTP ${request.status}）`))
        return
      }
      // S3 の CORS 設定で ExposeHeaders に ETag が無いとここが null になる。
      // 設計書 §6.2 が「最も頻出する事故」とする箇所なので、原因を明示する。
      const etag = request.getResponseHeader('ETag')
      if (!etag) {
        reject(
          new Error(
            'ETag を取得できませんでした。' +
              'S3 の CORS 設定で ExposeHeaders に ETag が含まれているか確認してください',
          ),
        )
        return
      }
      resolve(etag)
    }

    request.onerror = () => reject(new Error('ネットワークエラーが発生しました'))
    request.onabort = () => reject(new DOMException('中断されました', 'AbortError'))

    options.signal?.addEventListener('abort', () => request.abort(), { once: true })
    request.send(body)
  })
}
