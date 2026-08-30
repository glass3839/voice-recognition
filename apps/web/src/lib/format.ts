/** 表示用の整形。数値をそのまま出すと桁が読めないため、単位付きにする。 */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** バイト数を読みやすい単位にする。放送用原盤は数十GBになるため GB / TB まで扱う。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'

  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  // B と KB は小数を出しても意味がない
  const digits = unit <= 1 ? 0 : 1
  return `${value.toFixed(digits)} ${UNITS[unit]}`
}

/** 0〜1 の割合を百分率にする。100% に達していないのに 100 と出さないよう切り捨てる。 */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '0%'
  const clamped = Math.min(Math.max(ratio, 0), 1)
  const percent = clamped >= 1 ? 100 : Math.floor(clamped * 100)
  return `${percent}%`
}

/** 残り時間の目安。秒数を「約 N 分」の形にする。 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 60) return `約 ${Math.ceil(seconds)} 秒`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `約 ${minutes} 分`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `約 ${hours} 時間` : `約 ${hours} 時間 ${rest} 分`
}
