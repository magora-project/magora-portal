// The /api/insight request behind the feed's insight cards (MapPage, useEcosystemInsight) and the
// ListenModal preview. The server generates the insight, and stores it for a public row; callers
// build the body (insightRequests.js, mapSections.js, listenSession.js) and keep their own UI state.
// `accessToken` is the signed-in user's, needed when the server has to use the caller's fields.
export async function postInsight(body, { fetch, accessToken = null }) {
  const headers = { 'Content-Type': 'application/json' }
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`
  const res = await fetch('/api/insight', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('insight request failed')
  const data = await res.json()
  return data.insight
}
