import { useState } from 'react'
import { mobileInsightBody, sessionInsightBody } from './insightRequests'

// Shared state + generation for the mobile "What's the ecosystem saying?" insight,
// used by both the live feed (MapPage) and the field journal (JournalPage). The server
// stores the insight on public rows, so the next viewer reads it instead of regenerating;
// the body also carries the Listen's fields, which the server uses (and does not save)
// for an owner's private Listen it cannot read. The card owns its own collapsed/expanded
// UI; this hook just holds per-Listen generation state
// (`insights[id]` → { loading | text | error }) and generates on demand.
export function useEcosystemInsight() {
  const [insights, setInsights] = useState({})

  async function requestInsight(m) {
    setInsights(prev => ({ ...prev, [m.id]: { loading: true } }))
    try {
      const res = await fetch('/api/insight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mobileInsightBody(m)),
      })
      if (!res.ok) throw new Error()
      const data = await res.json()
      setInsights(prev => ({ ...prev, [m.id]: { text: data.insight } }))
    } catch {
      setInsights(prev => ({ ...prev, [m.id]: { error: true } }))
    }
  }

  return { insights, requestInsight }
}

// Session variant: the ecosystem insight for a whole Listen session (a
// public_listen_sessions row). Same behavior as above, but keyed on the session;
// the server stores the insight on the session row.
export function useSessionInsight() {
  const [insights, setInsights] = useState({})

  async function requestInsight(s) {
    setInsights(prev => ({ ...prev, [s.id]: { loading: true } }))
    try {
      const res = await fetch('/api/insight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionInsightBody(s)),
      })
      if (!res.ok) throw new Error()
      const data = await res.json()
      setInsights(prev => ({ ...prev, [s.id]: { text: data.insight } }))
    } catch {
      setInsights(prev => ({ ...prev, [s.id]: { error: true } }))
    }
  }

  return { insights, requestInsight }
}
