import { MIN_CONFIDENCE } from '../../src/lib/confidence.js'
import { isHiddenSpecies } from '../../src/lib/hiddenSpecies.js'
import { HABITATS, CANOPY, DISTURBANCE } from '../../src/lib/listen.js'
import { labelFor } from './labels.mjs'

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):?(\d{2}))$/

// Date.parse rolls an impossible date over (2026-02-30 becomes March 2), so check each field.
function isRealTimestamp(t) {
  const m = typeof t === 'string' ? ISO.exec(t) : null
  if (!m) return false
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return false
  if (h > 23 || mi > 59 || se > 59) return false
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false
  return !Number.isNaN(Date.parse(t))
}

function chip(value, list) {
  if (typeof value !== 'string') return null
  const v = value.toLowerCase()
  const hit = list.find(c => c.toLowerCase() === v)
  return hit ? hit.toLowerCase() : null
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function cleanSpecies(species) {
  if (!Array.isArray(species)) return []
  const out = []
  for (const e of species) {
    if (!e || typeof e !== 'object') continue
    const label = labelFor(e.common_name)
    if (!label) continue
    if (typeof e.confidence !== 'number' || !Number.isFinite(e.confidence)) continue
    if (e.confidence < MIN_CONFIDENCE || isHiddenSpecies(label.common_name)) continue
    out.push({ common_name: label.common_name, scientific_name: label.scientific_name, confidence: e.confidence })
  }
  return out
}

export function sanitizeListenRow(row, timeField) {
  const t = row?.[timeField]
  if (!isRealTimestamp(t)) {
    return { ok: false, reason: `${timeField} is not an ISO-8601 timestamp` }
  }
  return {
    ok: true,
    input: {
      species: cleanSpecies(row.species),
      lat: num(row.lat),
      lon: num(row.lon),
      detected_at: t,
      tz_offset: num(row.tz_offset),
      habitat_type: chip(row.habitat_type, HABITATS),
      canopy_cover: chip(row.canopy_cover, CANOPY),
      water_present: typeof row.water_present === 'boolean' ? row.water_present : null,
      disturbance_level: chip(row.disturbance_level, DISTURBANCE),
    },
  }
}
