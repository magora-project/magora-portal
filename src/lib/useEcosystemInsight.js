import { useState } from 'react'
import { supabase } from './supabase'
import { accessToken } from './accessToken'
import { postInsight } from './insightClient'
import { mobileInsightBody, sessionInsightBody } from './insightRequests'

// Shared state + generation for the mobile "What's the ecosystem saying?" insight,
// used by both the live feed (MapPage) and the field journal (JournalPage). The server
// stores the insight on public rows, so the next viewer reads it instead of regenerating;
// the body also carries the Listen's fields, which the server uses (and does not save)
// for a signed-in user on a Listen it cannot read, such as one no longer public. The card owns its
// own collapsed/expanded UI; this hook just holds per-Listen generation state
// (`insights[id]` → { loading | text | error }) and generates on demand.
export function useEcosystemInsight() {
  const [insights, setInsights] = useState({})

  async function requestInsight(m) {
    setInsights(prev => ({ ...prev, [m.id]: { loading: true } }))
    try {
      const text = await postInsight(mobileInsightBody(m), { fetch: window.fetch.bind(window), accessToken: await accessToken(supabase) })
      setInsights(prev => ({ ...prev, [m.id]: { text } }))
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
      const text = await postInsight(sessionInsightBody(s), { fetch: window.fetch.bind(window), accessToken: await accessToken(supabase) })
      setInsights(prev => ({ ...prev, [s.id]: { text } }))
    } catch {
      setInsights(prev => ({ ...prev, [s.id]: { error: true } }))
    }
  }

  return { insights, requestInsight }
}
