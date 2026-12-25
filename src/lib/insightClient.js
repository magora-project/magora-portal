// The /api/insight request behind the feed's insight cards (MapPage, useEcosystemInsight). The server
// generates and stores the insight; callers build the body (insightRequests.js, mapSections.js) and
// keep their own UI state.
export async function postInsight(body, { fetch }) {
  const res = await fetch('/api/insight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('insight request failed')
  const data = await res.json()
  return data.insight
}
