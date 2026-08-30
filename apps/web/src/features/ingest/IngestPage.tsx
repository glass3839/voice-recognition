/**
 * 素材搬入ページ（設計書 §6.2）。
 *
 * **ログイン不要。** 外部クライアントは Cognito のアカウントを持たないため、
 * URL に含まれる搬入トークンが唯一の資格情報になる。
 *
 * トークンは URL から取り出したあと、API へは必ずヘッダで送る。
 * パスに載せるとアクセスログに平文で残るため（§6.2）。
 */
import { useCallback, useState } from 'react'
import { useParams } from 'react-router'
import { Panel, PanelHeader } from '@/components/Panel'
import { Button } from '@/components/ui/button'
import { FileDropZone } from './components/FileDropZone'
import { FileSummary } from './components/FileSummary'
import { UploadProgress } from './components/UploadProgress'
import { UploadAborted, UploadDone, UploadFailed } from './components/UploadResult'
import { useUpload } from './useUpload'

export default function IngestPage() {
  const { token } = useParams<{ token: string }>()
  const [file, setFile] = useState<File | null>(null)
  const { state, remainingSeconds, start, abort, reset } = useUpload(token ?? '')

  const retry = useCallback(() => {
    reset()
    setFile(null)
  }, [reset])

  if (!token) {
    return (
      <PageShell>
        <Panel>
          <UploadFailed message="搬入用のリンクが正しくありません。担当者にご確認ください。" />
        </Panel>
      </PageShell>
    )
  }

  const isBusy = state.phase === 'preparing' || state.phase === 'uploading' || state.phase === 'completing'

  return (
    <PageShell>
      <Panel>
        <PanelHeader
          title="素材の搬入"
          description="映像素材をアップロードします。大きなファイルは自動で分割して送信されます。"
        />

        {state.phase === 'done' && state.result ? (
          <UploadDone fileName={file?.name ?? ''} />
        ) : state.phase === 'error' ? (
          <UploadFailed message={state.error ?? ''} onRetry={retry} />
        ) : state.phase === 'aborted' ? (
          <UploadAborted onRetry={retry} />
        ) : (
          <div className="space-y-6">
            {file === null ? (
              <FileDropZone onSelect={setFile} />
            ) : (
              <FileSummary file={file} onClear={isBusy ? undefined : () => setFile(null)} />
            )}

            {isBusy ? (
              <>
                <UploadProgress state={state} remainingSeconds={remainingSeconds} />
                <div className="flex justify-end">
                  <Button type="button" variant="outline" onClick={abort}>
                    中断する
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="lg"
                  disabled={file === null}
                  onClick={() => file && start(file)}
                >
                  アップロードを開始
                </Button>
              </div>
            )}
          </div>
        )}
      </Panel>
    </PageShell>
  )
}

function PageShell({ children }: { readonly children: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col justify-center px-6 py-12">
      <div className="mb-8">
        <p className="text-sm font-medium tracking-wider text-primary uppercase">
          Subtitling Workflow
        </p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-foreground">素材搬入</h1>
      </div>
      {children}
    </main>
  )
}
