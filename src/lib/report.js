import { useState, useCallback } from 'react'

// Node Phenology Report client — fetches the node's report on demand, in the node's own first-person
// voice, at a chosen cadence (daily / seasonal / annual — v1.1). Mirrors usePulseNarrative's
// check-before-generate: /api/report-ondemand builds the grounded ReportPayload, narrates it on the
// report tier (Sonnet), and caches it (node_reports). A `{ report: null }` (a quiet period with
// nothing to author) is a calm empty state, not an error. Place data only.

// Cadence options for the selector (daily first). Labels are the reader-facing framing.
export const REPORT_CADENCES = [
  { id: 'daily', label: 'Today' },
  { id: 'seasonal', label: 'This season' },
  { id: 'annual', label: 'This year' },
]

// Infer cadence from a period_key: 'YYYY-MM-DD' daily, 'YYYY-<season>' seasonal, 'YYYY' annual.
export function cadenceForPeriodKey(key) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return 'daily'
  if (/^\d{4}-(winter|spring|summer|autumn)$/.test(key)) return 'seasonal'
  if (/^\d{4}$/.test(key)) return 'annual'
  return null
}

// The state for a report the endpoint returned. An unsaved one has no period key: its public page would
// show an older report, or none, so the node page offers no link to it.
export function reportState(report) {
  if (!report?.narrative) return { status: 'empty' }
  const periodKey = report.saved ? report.payload?.period_key : null
  return { status: 'ready', text: report.narrative, payload: report.payload, periodKey }
}

export function useNodeReport(nodeId) {
  const [state, setState] = useState({ status: 'idle' }) // idle | loading | ready | empty | error
  const [cadence, setCadence] = useState('daily')

  // `c` lets selectCadence pass the new id immediately (setCadence is async — avoids a stale read).
  const load = useCallback(async (c = cadence) => {
    if (!nodeId) return
    setState({ status: 'loading' })
    try {
      const res = await fetch('/api/report-ondemand', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node_id: nodeId, cadence: c }),
      })
      if (!res.ok) { setState({ status: 'error' }); return }
      const data = await res.json()
      setState(reportState(data.report))
    } catch {
      setState({ status: 'error' })
    }
  }, [nodeId, cadence])

  const selectCadence = useCallback((c) => { setCadence(c); load(c) }, [load])

  return { ...state, cadence, cadences: REPORT_CADENCES, load, selectCadence }
}
