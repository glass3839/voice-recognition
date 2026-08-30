/**
 * マルチパートアップロードの制御（設計書 §6.2）。
 *
 * React に依存させない。ここが搬入機能の中核であり、
 * UI と切り離しておくことで単体テストできる。
 *
 * 扱う要件:
 *   - パートを並列で送る（順不同で構わない）
 *   - 署名付き URL は 50 個ずつ受け取り、使い切ったら追加取得する
 *     （一括発行すると Lambda 実行ロールの認証情報の寿命で失効する）
 *   - 各パートの ETag を集め、完了時にまとめて渡す
 *   - 中断できる
 */

import { completeUpload, fetchMoreUrls, startUpload, uploadPart } from './api'
import type { CompletedPart, CompleteUploadResponse, PartUrl } from './types'

/** 同時に送るパート数。増やすほど速いが、回線と端末の負荷が上がる */
const DEFAULT_CONCURRENCY = 4

/** 一度に取得する署名付き URL の数。API 側の上限と揃える */
const URL_BATCH_SIZE = 50

export interface UploadProgress {
  readonly uploadedBytes: number
  readonly totalBytes: number
  readonly completedParts: number
  readonly totalParts: number
}

export interface UploadOptions {
  readonly token: string
  readonly file: File
  readonly signal?: AbortSignal
  readonly concurrency?: number
  readonly onProgress?: (progress: UploadProgress) => void
  /** 完了した ETag が確定するたびに呼ばれる。中断再開の記録用 */
  readonly onPartCompleted?: (part: CompletedPart) => void
}

/** ファイルから指定パート番号の範囲を切り出す */
function sliceForPart(file: File, partNumber: number, partSize: number): Blob {
  const start = (partNumber - 1) * partSize
  return file.slice(start, Math.min(start + partSize, file.size))
}

/**
 * 署名付き URL を必要に応じて追加取得しながら供給する。
 *
 * start で受け取った分を使い切ったら、次の 50 個をまとめて取りに行く。
 */
class PartUrlSupplier {
  private readonly urls = new Map<number, string>()
  // erasableSyntaxOnly が有効なため、コンストラクタ引数に修飾子を付ける記法は使えない
  private readonly token: string
  private readonly uploadId: string
  private readonly totalParts: number

  constructor(
    token: string,
    uploadId: string,
    initial: readonly PartUrl[],
    totalParts: number,
  ) {
    this.token = token
    this.uploadId = uploadId
    this.totalParts = totalParts
    for (const entry of initial) this.urls.set(entry.part_number, entry.url)
  }

  async urlFor(partNumber: number): Promise<string> {
    const cached = this.urls.get(partNumber)
    if (cached) return cached

    // この番号を含む 50 個分をまとめて取得する。
    // 1つずつ取りに行くとリクエスト数がパート数と同じになる。
    const from = partNumber
    const to = Math.min(partNumber + URL_BATCH_SIZE - 1, this.totalParts)
    const wanted: number[] = []
    for (let n = from; n <= to; n += 1) {
      if (!this.urls.has(n)) wanted.push(n)
    }

    const response = await fetchMoreUrls(this.token, this.uploadId, wanted)
    for (const entry of response.part_urls) this.urls.set(entry.part_number, entry.url)

    const url = this.urls.get(partNumber)
    if (!url) throw new Error(`パート ${partNumber} の URL を取得できませんでした`)
    return url
  }
}

/**
 * ファイルを分割してアップロードし、完了させる。
 *
 * 失敗・中断時は例外を投げる。呼び出し側で状態を更新すること。
 */
export async function uploadFile(options: UploadOptions): Promise<CompleteUploadResponse> {
  const { token, file, signal, onProgress, onPartCompleted } = options
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY

  const started = await startUpload(token, file)
  const supplier = new PartUrlSupplier(
    token,
    started.upload_id,
    started.part_urls,
    started.part_count,
  )

  const completed: CompletedPart[] = []
  // パートごとの送信済みバイト数。再送されると値が戻るため、
  // 合計は毎回この表から作り直す（加算していくとずれる）
  const bytesByPart = new Map<number, number>()

  const report = () => {
    let uploaded = 0
    for (const value of bytesByPart.values()) uploaded += value
    onProgress?.({
      uploadedBytes: uploaded,
      totalBytes: file.size,
      completedParts: completed.length,
      totalParts: started.part_count,
    })
  }

  // 次に処理すべきパート番号。各ワーカーがここから取っていく
  let nextPart = 1
  const takeNext = (): number | null => (nextPart <= started.part_count ? nextPart++ : null)

  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) throw new DOMException('中断されました', 'AbortError')
      const partNumber = takeNext()
      if (partNumber === null) return

      const url = await supplier.urlFor(partNumber)
      const blob = sliceForPart(file, partNumber, started.part_size)

      const etag = await uploadPart(url, blob, {
        signal,
        onProgress: (loaded) => {
          bytesByPart.set(partNumber, loaded)
          report()
        },
      })

      // 進捗の取りこぼしを防ぐため、完了時に実サイズで確定させる
      bytesByPart.set(partNumber, blob.size)
      const part = { part_number: partNumber, etag }
      completed.push(part)
      onPartCompleted?.(part)
      report()
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, started.part_count) }, worker))

  return completeUpload(token, started.upload_id, completed)
}
