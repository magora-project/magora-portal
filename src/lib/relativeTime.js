// "just now", "<n> min ago", "<n>h ago" or "<n>d ago" for an ISO time, measured from `now`. It does not
// depend on any time zone, so a Listen captured anywhere reads correctly wherever it is viewed. A time
// in the future reads "just now".
export function relativeTime(iso, now = Date.now()) {
  const mins = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000))
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.round(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.round(hrs / 24)}d ago`
}
