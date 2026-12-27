import { MIN_CONFIDENCE } from './confidence.js'
import { isHiddenSpecies } from './hiddenSpecies.js'

// Request bodies for /api/insight. The server reads a public row by `kind` and `id`, generates the
// insight from the database and stores it. The fields below are used only when the server cannot use
// the public row (a failed read, or a Listen no longer public), and only for a signed-in user: it
// generates from them and saves nothing.
const confident = list => (list || []).filter(s => s.confidence >= MIN_CONFIDENCE && !isHiddenSpecies(s.common_name))

export function mobileInsightBody(m) {
  return {
    kind: 'mobile_detection', id: m.id, species: confident(m.species),
    lat: m.lat, lon: m.lon, detected_at: m.detected_at,
    // Prefer the recorder's stored offset; else the viewer's (same tz in the common
    // case). Falls back server-side to the longitude estimate if neither is present.
    tz_offset: m.tz_offset ?? new Date().getTimezoneOffset(),
    habitat_type: m.habitat_type, canopy_cover: m.canopy_cover,
    water_present: m.water_present, disturbance_level: m.disturbance_level,
  }
}

// A whole Listen session (a public_listen_sessions row); its `species` is already aggregated by the view.
export function sessionInsightBody(s) {
  return {
    kind: 'listen_session', id: s.id, species: confident(s.species),
    lat: s.lat, lon: s.lon, detected_at: s.started_at,
    tz_offset: new Date().getTimezoneOffset(),
    habitat_type: s.habitat_type, canopy_cover: s.canopy_cover,
    water_present: s.water_present, disturbance_level: s.disturbance_level,
  }
}

// Normalize the modal's raw metadata chips to the column shapes shared by the
// listen_sessions row and the /api/insight payload.
export function normalizeMetadata(m) {
  return {
    habitat_type: m?.habitat?.toLowerCase() ?? null,
    canopy_cover: m?.canopy?.toLowerCase() ?? null,
    water_present: m?.water == null ? null : m.water === 'Yes',
    disturbance_level: m?.disturbance?.toLowerCase() ?? null,
    observer_notes: m?.notes?.trim() || null,
  }
}

// The listen_sessions update that publishes an outing. It carries no insight: the server
// generates and stores the public session's insight itself (see storeSessionInsight).
export function sessionPublishUpdate({ center, metadata, nowIso }) {
  return {
    lat: center?.lat ?? null,
    lon: center?.lon ?? null,
    ended_at: nowIso,
    ...normalizeMetadata(metadata),
    published: true,
  }
}

// Ask the server to generate and store the insight for a published session. Never throws.
export async function storeSessionInsight(id, fetchFn = globalThis.fetch) {
  try {
    const res = await fetchFn('/api/insight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'listen_session', id }),
    })
    if (!res.ok) {
      console.warn('storeSessionInsight: server returned', res.status)
      return false
    }
    return true
  } catch {
    console.warn('storeSessionInsight: request failed')
    return false
  }
}
