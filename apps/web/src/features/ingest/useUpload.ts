/**
 * upload.ts（React に依存しない中核ロジック）を画面の状態へ橋渡しする。
 *
 * ここには判断を書かない。分割や並列制御は upload.ts が持つ。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { IngestApiError } from './api'
import { uploadFile } from './upload'
import type { UploadState } from './types'

const INITIAL: UploadState = {
  phase: 'idle',
  uploadedBytes: 0,
  totalBytes: 0,
  completedParts: 0,
  totalParts: 0,
  error: null,
  result: null,
}

export interface UseUploadResult {
  readonly state: UploadState
  /** 送信速度から算出した残り時間（秒）。算出できないうちは null */
  readonly remainingSeconds: number | null
  readonly start: (file: File) => Promise<void>
  readonly abort: () => void
  readonly reset: () => void
}

export function useUpload(token: string): UseUploadResult {
  const [state, setState] = useState<UploadState>(INITIAL)
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null)

  const controllerRef = useRef<AbortController | null>(null)
  const startedAtRef = useRef<number>(0)
  // 画面を離れた後に setState しないための印
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // 画面を離れたら送信も止める
      controllerRef.current?.abort()
    }
  }, [])

  const start = useCallback(
    async (file: File) => {
      const controller = new AbortController()
      controllerRef.current = controller
      startedAtRef.current = Date.now()
      setRemainingSeconds(null)
      setState({ ...INITIAL, phase: 'preparing', totalBytes: file.size })

      try {
        const result = await uploadFile({
          token,
          file,
          signal: controller.signal,
          onProgress: (progress) => {
            if (!mountedRef.current) return
            setState((previous) => ({
              ...previous,
              phase: 'uploading',
              uploadedBytes: progress.uploadedBytes,
              totalBytes: progress.totalBytes,
              completedParts: progress.completedParts,
              totalParts: progress.totalParts,
            }))

            // 平均速度から残りを見積もる。開始直後は値が暴れるので出さない
            const elapsed = (Date.now() - startedAtRef.current) / 1000
            if (elapsed > 3 && progress.uploadedBytes > 0) {
              const bytesPerSecond = progress.uploadedBytes / elapsed
              const rest = progress.totalBytes - progress.uploadedBytes
              setRemainingSeconds(rest / bytesPerSecond)
            }
          },
        })

        if (!mountedRef.current) return
        setState((previous) => ({
          ...previous,
          phase: 'done',
          uploadedBytes: previous.totalBytes,
          completedParts: previous.totalParts,
          result,
        }))
        setRemainingSeconds(null)
      } catch (error) {
        if (!mountedRef.current) return
        if (error instanceof DOMException && error.name === 'AbortError') {
          setState((previous) => ({ ...previous, phase: 'aborted' }))
          return
        }
        setState((previous) => ({
          ...previous,
          phase: 'error',
          error: describeError(error),
        }))
      } finally {
        controllerRef.current = null
      }
    },
    [token],
  )

  const abort = useCallback(() => controllerRef.current?.abort(), [])

  const reset = useCallback(() => {
    controllerRef.current?.abort()
    setState(INITIAL)
    setRemainingSeconds(null)
  }, [])

  return { state, remainingSeconds, start, abort, reset }
}

/** 利用者が次に何をすべきか分かる文言にする */
function describeError(error: unknown): string {
  if (error instanceof IngestApiError) {
    switch (error.code) {
      case 'TOKEN_NOT_FOUND':
        return 'この搬入用リンクは無効か、既に使用済みです。担当者に再発行を依頼してください。'
      case 'TOKEN_EXPIRED':
        return '搬入用リンクの有効期限が切れています。担当者に再発行を依頼してください。'
      case 'FILE_TOO_LARGE':
        return 'ファイルが大きすぎます。' + error.message
      default:
        return error.message
    }
  }

  if (error instanceof Error) {
    // fetch がネットワーク層で失敗すると "Failed to fetch" としか出ない。
    // 実際の原因は回線断・サーバ停止・CORS 設定漏れのいずれかで、
    // そのまま見せても利用者には何も分からない。
    if (/failed to fetch|networkerror|load failed/i.test(error.message)) {
      return 'サーバーに接続できませんでした。通信環境を確認して、もう一度お試しください。'
    }
    return error.message
  }
  return '不明なエラーが発生しました'
}
