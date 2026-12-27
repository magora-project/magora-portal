// Node Phenology Report — shared resolve → cache-check → build → narrate → cache flow.
//
// One check-before-generate path used by BOTH the on-demand endpoint (api/report-ondemand.js) and
// the batch scheduler (api/report-cron.js), so the two never drift. Keyed on
// (node_id, cadence, period_key); a current cached row (narrated_at >= generated_at, and either
// generated at or after the period's end or, while the period is open, at most 6 hours old) is
// returned with NO model call. Writes go through set_node_report (service_role). Place data only.

import { pgFetch } from '../_pulse/db.js'
import { nodeCoords } from '../_pulse/sources.js'
import { buildReport, resolveReportWindow } from './payload.js'
import { narrateReport } from './narrate-report.js'
import { fetchCachedReport, sbRpcService } from './db.js'

// How long a row generated before its period ended is reused while the period is still open.
export const REPORT_PARTIAL_TTL_MS = 6 * 60 * 60 * 1000
// A build that starts before the period ends is saved only with more than this left.
export const REPORT_SAVE_MARGIN_MS = 5 * 60 * 1000

// A stored narrative that is at least as new as the payload it was written from.
function hasNarrative(row) {
  return Boolean(
    row?.narrative &&
      row.narrated_at &&
      new Date(row.narrated_at).getTime() >= new Date(row.generated_at).getTime(),
  )
}

/**
 * True when a stored row can be served without rebuilding: it has a narrative, and it was generated
 * at or after the period's end, or the period is still open and it is at most 6 hours old.
 * @param {object|null} row  a node_reports row
 * @param {string} windowEnd  ISO timestamp (exclusive end of the period)
 * @param {number} now  milliseconds
 */
export function isReportCurrent(row, windowEnd, now) {
  if (!hasNarrative(row)) return false
  const end = Date.parse(windowEnd)
  const generated = Date.parse(row.generated_at)
  return generated >= end || (now < end && now - generated <= REPORT_PARTIAL_TTL_MS)
}

/**
 * set_node_report stamps generated_at when the row is saved, not when its data was read, so a build
 * that read before the period ended and saved after it would pass for complete.
 * @param {number} startedAt  milliseconds, taken before the build's data reads
 * @param {string} windowEnd  ISO timestamp
 * @param {number} now  milliseconds, just before the save
 */
export function maySaveReport(startedAt, windowEnd, now) {
  const end = Date.parse(windowEnd)
  return startedAt >= end || end - now > REPORT_SAVE_MARGIN_MS
}

/**
 * Resolve the period, check the cache, and generate+cache on miss.
 * @param {string} nodeId
 * @param {"daily"|"seasonal"|"annual"} cadence
 * @param {string} [dateOrKey]  period_key or a reference date; defaults to the current period
 * @param {string} [voice]      report voice (default 'node')
 * @returns {Promise<{ periodKey:string, report:object|null, error?:string, cached?:boolean, nodeUnread?:boolean }>}
 *   report=null => nothing authored (not cached): a quiet period, or no stored narrative and a node
 *   that is inactive, unknown or unreadable. error set => generation failed. nodeUnread => the node was
 *   unknown or unreadable, so nothing could be authored.
 */
export async function generateReportForNode(nodeId, cadence, dateOrKey, voice = 'node') {
  // Latitude is needed only to NAME the season by hemisphere; daily/annual don't need it.
  const seasonalRead = cadence === 'seasonal' ? await nodeCoords(nodeId) : null
  // Resolved once: the cache key, the freshness test, the payload and the save all use this window.
  const window = resolveReportWindow(cadence, dateOrKey, seasonalRead?.lat ?? null)
  const periodKey = window.period_key

  // Cache-first: a current cached row (see isReportCurrent) short-circuits.
  const cached = await fetchCachedReport(pgFetch, nodeId, cadence, periodKey)
  const served = () => ({
    periodKey,
    cached: true,
    report: { payload: cached.payload, narrative: cached.narrative, voice: cached.voice, model: cached.model, cached: true, saved: true },
  })
  // A node that could not be read is reported to the caller: nothing can be rebuilt for it, and a
  // season named without its latitude may be the other hemisphere's.
  const unread = (node) => (node ? {} : { nodeUnread: true })
  if (isReportCurrent(cached, window.end, Date.now())) {
    return { ...served(), ...(seasonalRead ? unread(seasonalRead.node) : {}) }
  }

  // Cache miss — but only a node known to be active may author anything new. One that has STOPPED
  // LISTENING simply stops adding days it did not witness, and an unknown node or a failed node read
  // authors nothing. A stored narrative that cannot be rebuilt is still served, however old (the
  // place's record is retained and readable).
  //
  // The gate lives here, after the cache check, rather than only in the cron: report-ondemand is
  // public and unauthenticated, so any visitor pressing "Read how this place has changed" on a
  // decommissioned node's page would otherwise mint a fresh first-person report through that door.
  // These publish to permalinks that unfurl share cards, so the claim has to be true wherever it
  // is triggered from.
  //
  // With nothing stored it returns the same quiet `report: null` a genuinely uneventful period
  // returns, so every caller already handles it — the cron counts it as `quiet` (or as an error when
  // the node could not be read), the UI shows its calm empty state.
  const { node } = seasonalRead ?? (await nodeCoords(nodeId))
  if (!node?.is_active) {
    return { ...(hasNarrative(cached) ? served() : { periodKey, report: null }), ...unread(node) }
  }

  // Miss / stale: build the grounded payload, then narrate on the report tier (Sonnet).
  const startedAt = Date.now()
  const payload = await buildReport(nodeId, cadence, periodKey, window)
  const out = await narrateReport(payload, voice)
  if (!out) return { periodKey, report: null } // quiet period, nothing to author
  if (out.error) return { periodKey, error: out.error }

  // Persist (service_role write), unless the build is too close to the period's end (maySaveReport):
  // the report is then returned unsaved. Best-effort: a failed write just regenerates next time. `saved`
  // tells the caller whether the report's public link leads to this text.
  let saved = false
  if (maySaveReport(startedAt, window.end, Date.now())) {
    saved = await sbRpcService('set_node_report', {
      p_node_id: nodeId,
      p_cadence: cadence,
      p_period_key: periodKey,
      p_payload: payload,
      p_narrative: out.text,
      p_voice: out.voice,
      p_model: out.model,
    }).then(() => true, (e) => {
      console.warn('set_node_report failed:', e.message)
      return false
    })
  }

  return { periodKey, cached: false, report: { payload, narrative: out.text, voice: out.voice, model: out.model, cached: false, saved } }
}
