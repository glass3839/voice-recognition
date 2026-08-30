import { useCallback, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ingestPageUrl } from '../ingestUrl'

interface IngestLinkFieldProps {
  readonly token: string
}

/**
 * 搬入用リンクの表示とコピー。
 *
 * 発行直後の画面と、素材一覧から辿ったときの両方で使う。
 * 同じ見た目・同じ操作にすることで、どちらから来ても迷わないようにする。
 */
export function IngestLinkField({ token }: IngestLinkFieldProps) {
  const [copied, setCopied] = useState(false)
  const url = ingestPageUrl(token)

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // クリップボードは権限や環境で失敗しうる。
      // その場合でも URL は画面に出ているので手動でコピーできる。
      setCopied(false)
    }
  }, [url])

  return (
    <div className="flex gap-2">
      <input
        readOnly
        value={url}
        aria-label="搬入用リンク"
        onFocus={(event) => event.currentTarget.select()}
        className="min-w-0 flex-1 rounded-xl border border-border bg-secondary/40 px-4 py-2.5 font-mono text-sm text-foreground"
      />
      <Button type="button" variant="outline" onClick={copy} className="shrink-0">
        {copied ? (
          <>
            <Check className="size-4" aria-hidden /> コピーしました
          </>
        ) : (
          <>
            <Copy className="size-4" aria-hidden /> コピー
          </>
        )}
      </Button>
    </div>
  )
}
