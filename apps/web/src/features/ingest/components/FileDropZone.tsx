import { useCallback, useRef, useState } from 'react'
import { UploadCloud } from 'lucide-react'
import { cn } from '@/lib/utils'

interface FileDropZoneProps {
  readonly onSelect: (file: File) => void
  readonly disabled?: boolean
}

/**
 * ファイルの選択。クリックとドラッグ&ドロップの両方に対応する。
 *
 * 放送用原盤は数十GBあり、エクスプローラから引きずってくる操作が自然なため、
 * ドロップを主、クリックを従とした見た目にしている。
 */
export function FileDropZone({ onSelect, disabled = false }: FileDropZoneProps) {
  const [isDragging, setIsDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault()
      setIsDragging(false)
      if (disabled) return
      // 複数投入されても1件目だけを扱う。1トークン＝1素材のため（設計書 §6.2）
      const file = event.dataTransfer.files.item(0)
      if (file) onSelect(file)
    },
    [disabled, onSelect],
  )

  const openPicker = useCallback(() => {
    if (!disabled) inputRef.current?.click()
  }, [disabled])

  return (
    <div
      onDrop={handleDrop}
      onDragOver={(event) => {
        event.preventDefault()
        if (!disabled) setIsDragging(true)
      }}
      onDragLeave={() => setIsDragging(false)}
      onClick={openPicker}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openPicker()
        }
      }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      aria-label="素材ファイルを選択"
      className={cn(
        'flex cursor-pointer flex-col items-center justify-center gap-4 rounded-2xl border-2 border-dashed px-8 py-14 text-center transition-colors',
        'border-border/70 bg-secondary/30 hover:border-primary/60 hover:bg-secondary/50',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        isDragging && 'border-primary bg-primary/10',
        disabled && 'pointer-events-none opacity-50',
      )}
    >
      <UploadCloud
        className={cn('size-12 transition-colors', isDragging ? 'text-primary' : 'text-muted-foreground')}
        aria-hidden
      />
      <div>
        <p className="text-base font-medium text-foreground">
          ファイルをここにドロップ
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          クリックして選択することもできます
        </p>
      </div>

      <input
        ref={inputRef}
        type="file"
        className="hidden"
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.item(0)
          if (file) onSelect(file)
          // 同じファイルを選び直せるようにする
          event.target.value = ''
        }}
      />
    </div>
  )
}
