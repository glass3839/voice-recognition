/**
 * マルチパートアップロードの制御ロジックのテスト（設計書 §6.2）。
 *
 * API 層をモックし、分割・並列送信・URL の追加取得・ETag の収集・
 * 中断が正しく動くことを確認する。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { uploadFile } from '../upload'

const MiB = 1024 * 1024

/**
 * File を作る。jsdom の File は slice が使えるので実物を使う。
 *
 * ただし数百 MiB を実際に確保するとワーカーがメモリ不足で落ちるため、
 * 中身が不要なテストでは makeSparseFile を使うこと。
 */
function makeFile(sizeBytes: number, name = 'マスター.mxf'): File {
  return new File([new Uint8Array(sizeBytes)], name, { type: 'application/mxf' })
}

/**
 * サイズだけ大きく見せる File。実データは確保しない。
 *
 * 分割数や URL の取得回数を確かめるテストでは、中身を読まないため
 * これで足りる。slice は空の Blob を返す。
 */
function makeSparseFile(sizeBytes: number, name = 'マスター.mxf'): File {
  const file = new File([], name, { type: 'application/mxf' })
  Object.defineProperty(file, 'size', { value: sizeBytes })
  return file
}

/** start が返す応答を組み立てる。part_urls は先頭 batch 個だけ返す */
function startResponse(fileSize: number, partSize: number, batch = 50) {
  const partCount = Math.max(1, Math.ceil(fileSize / partSize))
  const urls = []
  for (let n = 1; n <= Math.min(partCount, batch); n += 1) {
    urls.push({ part_number: n, url: `https://s3.example/part/${n}` })
  }
  return { upload_id: 'upload-1', part_size: partSize, part_count: partCount, part_urls: urls }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('uploadFile', () => {
  it('全パートを送って完了まで到達する', async () => {
    const file = makeFile(20 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    const put = vi.spyOn(api, 'uploadPart').mockImplementation(async (url) => {
      const n = url.split('/').pop()
      return `"etag-${n}"`
    })
    const complete = vi
      .spyOn(api, 'completeUpload')
      .mockResolvedValue({ asset_id: 'asset_1', s3_key: 'assets/asset_1/master.mxf' })

    const result = await uploadFile({ token: 'tok', file })

    expect(put).toHaveBeenCalledTimes(3) // 8+8+4 MiB
    expect(result.asset_id).toBe('asset_1')

    // 完了時に全パートの ETag が渡る
    const parts = complete.mock.calls[0][2]
    expect([...parts].map((p) => p.part_number).sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect([...parts].every((p) => p.etag.startsWith('"etag-'))).toBe(true)
  })

  it('最終パートだけサイズが小さくなる', async () => {
    const file = makeFile(20 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    const sizes: number[] = []
    vi.spyOn(api, 'uploadPart').mockImplementation(async (_url, blob) => {
      sizes.push(blob.size)
      return '"etag"'
    })
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ asset_id: 'a', s3_key: 'k' })

    await uploadFile({ token: 'tok', file, concurrency: 1 })

    expect(sizes).toEqual([8 * MiB, 8 * MiB, 4 * MiB])
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(file.size)
  })

  it('50個を使い切ったら署名付きURLを追加取得する', async () => {
    // 60 パートになるサイズ。start では 50 個しか返らない
    const partSize = 8 * MiB
    // 中身は読まないため、サイズだけ大きく見せる（480MiB を実確保しない）
    const file = makeSparseFile(60 * partSize)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, partSize))
    vi.spyOn(api, 'uploadPart').mockResolvedValue('"etag"')
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ asset_id: 'a', s3_key: 'k' })

    const more = vi.spyOn(api, 'fetchMoreUrls').mockImplementation(async (_t, _u, numbers) => ({
      part_urls: numbers.map((n) => ({ part_number: n, url: `https://s3.example/part/${n}` })),
    }))

    await uploadFile({ token: 'tok', file, concurrency: 1 })

    expect(more).toHaveBeenCalled()
    // 1つずつではなく、まとめて取りに行く
    const requested = more.mock.calls[0][2]
    expect(requested.length).toBeGreaterThan(1)
    // 51〜60 が要求される
    expect(requested[0]).toBe(51)
  })

  it('進捗が単調に増え、最終的に全体サイズに一致する', async () => {
    const file = makeFile(20 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    vi.spyOn(api, 'uploadPart').mockImplementation(async (_url, blob, opts) => {
      opts?.onProgress?.(blob.size / 2)
      opts?.onProgress?.(blob.size)
      return '"etag"'
    })
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ asset_id: 'a', s3_key: 'k' })

    const seen: number[] = []
    await uploadFile({
      token: 'tok',
      file,
      concurrency: 1,
      onProgress: (p) => seen.push(p.uploadedBytes),
    })

    expect(seen.length).toBeGreaterThan(0)
    // 逆行しない
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1])
    expect(seen.at(-1)).toBe(file.size)
  })

  it('並列数を超えて同時送信しない', async () => {
    const file = makeSparseFile(80 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ asset_id: 'a', s3_key: 'k' })

    let inFlight = 0
    let maxInFlight = 0
    vi.spyOn(api, 'uploadPart').mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 1))
      inFlight -= 1
      return '"etag"'
    })

    await uploadFile({ token: 'tok', file, concurrency: 3 })
    expect(maxInFlight).toBeLessThanOrEqual(3)
  })

  it('中断すると例外になり、完了処理を呼ばない', async () => {
    const file = makeSparseFile(80 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    const complete = vi.spyOn(api, 'completeUpload')

    const controller = new AbortController()
    let sent = 0
    vi.spyOn(api, 'uploadPart').mockImplementation(async () => {
      sent += 1
      if (sent === 2) controller.abort()
      return '"etag"'
    })

    await expect(
      uploadFile({ token: 'tok', file, signal: controller.signal, concurrency: 1 }),
    ).rejects.toThrow()
    expect(complete).not.toHaveBeenCalled()
  })

  it('パート送信が失敗したら完了処理を呼ばない', async () => {
    const file = makeFile(20 * MiB)
    vi.spyOn(api, 'startUpload').mockResolvedValue(startResponse(file.size, 8 * MiB))
    const complete = vi.spyOn(api, 'completeUpload')
    vi.spyOn(api, 'uploadPart').mockRejectedValue(
      new Error('ETag を取得できませんでした。S3 の CORS 設定を確認してください'),
    )

    await expect(uploadFile({ token: 'tok', file })).rejects.toThrow(/ETag/)
    expect(complete).not.toHaveBeenCalled()
  })
})
