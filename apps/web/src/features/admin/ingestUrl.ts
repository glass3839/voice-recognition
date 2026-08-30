/** 搬入ページのパスを、メールに貼れる絶対 URL にする。 */
export function ingestPageUrl(token: string): string {
  return new URL(`/ingest/${token}`, window.location.origin).toString()
}
