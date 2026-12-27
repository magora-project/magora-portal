import { verifyCaller } from './_lib/caller.js'
import { isUuid } from './_lib/params.js'
import { sanitizeListenRow } from './_insight/vocabulary.mjs'
import { fetchSpeciesCounts, nearbyPromptBlock } from './_insight/nearby.mjs'
import { saveInsight } from './_insight/save.mjs'

// Model for ecosystem-insight generation. Kept in one place (Task F) so the
// high-volume insight path and any future low-volume report path can use
// different tiers with a single edit. Haiku 4.5 for insights: the July 2026
// side-by-side eval found it holds Sonnet's voice/framing at ~half the cost
// (see TASKS.md Task F). generateInsight strips em-dashes, which Haiku ignores.
export const INSIGHT_MODEL = 'claude-haiku-4-5-20251001'

// The most of a signed-in caller's `observer_notes`, their only free text, that reaches the prompt.
export const NOTES_MAX = 1000

// Range gate (20260720): keep quarantined range false-positives (a penguin, a Rook at Casa
// Colibri) out of the narrative — both the detection being explained and the co-occurring /
// diversity context it's set against. Null-safe → fail-open: unchecked / plausible / null all
// pass; only range_status = 'quarantined' is withheld. Append with `&` to a detections query.
const RANGE_OK = 'or=(range_status.is.null,range_status.neq.quarantined)'

// Turn a fully-assembled prompt into an insight. Prompt-building and the model
// call are kept separate so the Task-F eval harness
// (scripts/eval-insight-models.mjs) can run the exact production prompt through
// different model tiers without duplicating any prompt text. Returns
// { text } on success or { error } (raw Claude error body) on failure.
export async function generateInsight(prompt, model = INSIGHT_MODEL) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 450, messages: [{ role: 'user', content: prompt }] }),
  })
  if (!response.ok) return { error: await response.text() }
  const text = (await response.json()).content[0].text
  // House style is commas and periods, never em-dashes (matches the app-wide
  // em-dash cleanup). The prompt asks for this, but Haiku ignores it, so enforce
  // it here regardless of model: replace em-dashes used as punctuation.
  return { text: text.replace(/\s*—\s*/g, ', ') }
}

// Vercel serverless function (Node runtime).
// Derive time-of-day description from UTC timestamp + Mountain Time offset.
// Never relies on the Pi's stored time_category which can be wrong due to
// UTC/local mismatch in the astral calculation.
function localTimeContext(utcString, minutesFromSunrise) {
  // If we have precise solar timing from the Pi, use it
  if (minutesFromSunrise != null) {
    if (minutesFromSunrise < -60)  return 'well before sunrise'
    if (minutesFromSunrise < -30)  return 'pre-dawn'
    if (minutesFromSunrise < 0)    return 'just before sunrise'
    if (minutesFromSunrise < 30)   return 'at sunrise'
    if (minutesFromSunrise < 120)  return 'early morning, within the dawn chorus window'
    if (minutesFromSunrise < 240)  return 'mid-morning'
    if (minutesFromSunrise < 360)  return 'late morning'
    if (minutesFromSunrise < 480)  return 'midday'
    if (minutesFromSunrise < 600)  return 'afternoon'
    if (minutesFromSunrise < 720)  return 'early evening'
    return 'dusk or night'
  }
  // Fallback: use Mountain Time (UTC-6) hour
  const localHour = new Date(new Date(utcString).getTime() - 6 * 60 * 60 * 1000).getUTCHours()
  if (localHour >= 21 || localHour < 4) return 'night'
  if (localHour < 6)  return 'pre-dawn'
  if (localHour < 8)  return 'early morning'
  if (localHour < 10) return 'mid-morning'
  if (localHour < 12) return 'late morning'
  if (localHour < 14) return 'midday'
  if (localHour < 17) return 'afternoon'
  if (localHour < 19) return 'early evening'
  return 'dusk'
}

async function dbFetch(supabaseUrl, apiKey, path, asArray = false) {
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      headers: { 'apikey': apiKey, 'Authorization': `Bearer ${apiKey}` }
    })
    if (!res.ok) return asArray ? [] : null
    const data = await res.json()
    if (asArray) return Array.isArray(data) ? data : []
    return Array.isArray(data) ? (data[0] || null) : data
  } catch { return asArray ? [] : null }
}

async function getEbirdContext(lat, lon, ebirdKey, detectedSpecies) {
  try {
    const res = await fetch(
      `https://api.ebird.org/v2/data/obs/geo/recent?lat=${lat}&lng=${lon}&dist=25&maxResults=50&back=7`,
      { headers: { 'X-eBirdApiToken': ebirdKey } }
    )
    if (!res.ok) return null
    const obs = await res.json()
    if (!obs?.length) return null

    const unique = [...new Map(obs.map(o => [o.speciesCode, o])).values()]
    const norm = detectedSpecies?.toLowerCase()
    const match = unique.find(o => o.comName?.toLowerCase() === norm)
    const daysSince = match?.obsDt
      ? Math.round((Date.now() - new Date(match.obsDt)) / 86400000)
      : null

    return {
      richness: unique.length,
      confirmed: !!match,
      daysSince,
      nearby: unique.filter(o => o.comName?.toLowerCase() !== norm).slice(0, 5).map(o => o.comName),
    }
  } catch { return null }
}

function labelForHour(h) {
  if (h >= 21 || h < 4) return 'night'
  if (h < 6)  return 'pre-dawn'
  if (h < 9)  return 'early morning'
  if (h < 12) return 'late morning'
  if (h < 14) return 'midday'
  if (h < 17) return 'afternoon'
  if (h < 19) return 'early evening'
  return 'dusk'
}

// Civil (wall-clock) local time of day from the recorder's own UTC offset. This matches
// the clock the listener was looking at. Preferred over the longitude/solar estimate,
// which can be 1-2 hours off from civil time (and worse under daylight saving) — that
// skew was labeling post-sunrise mornings as "pre-dawn". tzOffsetMin is
// Date.getTimezoneOffset() captured on the device (minutes; UTC = local + offset).
function civilTimeOfDay(utcString, tzOffsetMin) {
  const local = new Date(new Date(utcString).getTime() - tzOffsetMin * 60000)
  return labelForHour(local.getUTCHours() + local.getUTCMinutes() / 60)
}

// Fallback when the device offset isn't available (older rows): approximate local time
// from longitude (solar time ≈ UTC + lon/15 hours). Coarser, but works anywhere.
function roughLocalTimeOfDay(utcString, lon) {
  const d = new Date(utcString)
  const utcHour = d.getUTCHours() + d.getUTCMinutes() / 60
  return labelForHour((utcHour + lon / 15 + 24) % 24)
}

async function reverseGeocodeServer(lat, lon) {
  try {
    const r = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=8&lat=${lat}&lon=${lon}`,
      { headers: { 'User-Agent': 'Magora/1.0 (ecological monitoring)' } },
    )
    if (!r.ok) return null
    const a = (await r.json()).address || {}
    const place = a.city || a.town || a.village || a.county
    return [place, a.state, a.country].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(', ') || null
  } catch { return null }
}

// Insight for a phone "Listen": no node/ACI/longitudinal history, but we have the
// species heard, the listener's place metadata, and (best of all) the recording's
// own coordinates for real eBird regional context — anywhere in the world.
export async function buildMobileInsightPrompt(body) {
  const { species = [], nearby = null, lat, lon, detected_at, tz_offset = null, habitat_type, canopy_cover, water_present, disturbance_level, observer_notes } = body
  // Either birds were heard, or we have the surrounding iNaturalist web to describe.
  if (!species.length && !nearby) return { error: 'species or nearby required' }

  const ebirdKey = process.env.EBIRD_API_KEY
  const top = species[0] || null

  const [placeLabel, ebird] = await Promise.all([
    (lat != null && lon != null) ? reverseGeocodeServer(lat, lon) : Promise.resolve(null),
    (ebirdKey && lat != null && lon != null) ? getEbirdContext(lat, lon, ebirdKey, top?.common_name) : Promise.resolve(null),
  ])

  const locationLabel = placeLabel || 'this location'
  // Prefer the recorder's real wall-clock time (device UTC offset); fall back to the
  // longitude/solar estimate only for older rows that didn't capture an offset.
  const timingDesc = detected_at == null ? null
    : tz_offset != null ? civilTimeOfDay(detected_at, tz_offset)
    : lon != null ? roughLocalTimeOfDay(detected_at, lon)
    : null
  const speciesDesc = species.slice(0, 6)
    .map(s => `${s.common_name}${s.scientific_name ? ` (${s.scientific_name})` : ''} at ${Math.round(s.confidence * 100)}%`)
    .join(', ')
  const metaDesc = [
    habitat_type && `Habitat: ${habitat_type}`,
    canopy_cover && `Canopy cover: ${canopy_cover}`,
    water_present != null && `Water nearby: ${water_present ? 'yes' : 'no'}`,
    disturbance_level && disturbance_level !== 'none' && `Disturbance level: ${disturbance_level}`,
  ].filter(Boolean).join('; ')
  const notesDesc = observer_notes && observer_notes.trim() ? observer_notes.trim() : null
  const ebirdDesc = ebird ? [
    `${ebird.richness} species reported within 25km in the past 7 days`,
    top && (ebird.confirmed
      ? `${top.common_name} is confirmed locally${ebird.daysSince != null ? ` (last eBird report ${ebird.daysSince} day${ebird.daysSince !== 1 ? 's' : ''} ago)` : ''}`
      : `${top.common_name} is not in recent local eBird reports, so it may be notable here`),
    ebird.nearby.length > 0 && `Also recently reported nearby: ${ebird.nearby.join(', ')}`,
  ].filter(Boolean).join('. ') : null

  // The surrounding multi-taxa web from iNaturalist (Tier 0). Emphasize the non-bird
  // life (plants/insects/mammals/fungi) — that's the cross-taxa value the mic can't hear.
  const nearbyDesc = nearby ? [
    `${(nearby.total_species ?? 0).toLocaleString()} species verified on iNaturalist within ${nearby.radius_km}km (research-grade)`,
    Array.isArray(nearby.groups) && nearby.groups.length
      ? `Breadth: ${nearby.groups.map(g => `${g.count} ${g.label}`).join(', ')}`
      : null,
    Array.isArray(nearby.top) && nearby.top.length
      ? `Non-bird life present: ${nearby.top.filter(t => t.iconic !== 'Aves').slice(0, 10).map(t => t.common || t.name).filter(Boolean).join(', ')}`
      : null,
  ].filter(Boolean).join('. ') : null

  const heardBirds = species.length > 0
  const mustBullets = [
    heardBirds
      ? 'Read ALL the birds heard together as a single community in one place, and say what that combination suggests about the habitat and what is happening right now (do not just describe one bird)'
      : 'No birds were confidently identified this time, so tell the story of what lives here from the surrounding iNaturalist web instead',
    nearbyDesc && (heardBirds
      ? 'Ground the moment in the whole ecosystem by connecting what was heard to the surrounding web it depends on (the plants, insects, mammals, and fungi), not just the birds'
      : 'Read the surrounding web (plants, insects, mammals, fungi) as one community and say what it suggests about this habitat'),
    (metaDesc || notesDesc) && 'Weave in what the listener told you about the place and their notes, where relevant',
    heardBirds && 'Infer what these birds are likely doing at this time of day and season',
    ebirdDesc && 'Use the regional picture to judge whether this is a typical or a notable mix for the area',
    'Stay grounded in the details given, do not editorialize or claim anything you cannot support from them',
    'Sound like real field curiosity, never a field guide entry',
    'Never open with a species name or "This recording"',
  ].filter(Boolean).map(b => `- ${b}`).join('\n')

  const prompt = `You are a field ecologist interpreting a single phone "Listen" — an ambient field recording someone made with their phone at ${locationLabel}. You write for curious non-biologists. Interpret this specific moment and place, never generic species facts. Plain prose, commas and periods, never em-dashes.

THE LISTEN
Location: ${locationLabel}${timingDesc ? `\nApproximate local time of day: ${timingDesc}` : ''}
${heardBirds ? `Birds heard (all in this one recording, BirdNET, filtered to what's plausible here now): ${speciesDesc}` : `BirdNET did not confidently identify any birds in this clip.`}
${metaDesc ? `The place (from the listener): ${metaDesc}` : ''}
${notesDesc ? `The listener's own notes: "${notesDesc}"` : ''}
${ebirdDesc ? `\nREGIONAL PICTURE (eBird, 25km, last 7 days)\n${ebirdDesc}` : ''}
${nearbyDesc ? `\nTHE SURROUNDING WEB (iNaturalist, research-grade nearby)\n${nearbyDesc}` : ''}

Write 3 to 4 sentences that turn this into a genuine ecological story about this place and moment. Your response must:
${mustBullets}`

  return { prompt }
}

export async function buildNodeInsightPrompt(body) {
  const {
    detection_id,
    species_name: fallbackSpecies,
    scientific_name: fallbackSci,
    confidence: fallbackConf,
    location: fallbackLocation,
    is_dawn_chorus: fallbackDawn,
  } = body

  if (!detection_id && !fallbackSpecies) {
    return { error: 'detection_id or species_name required', status: 400 }
  }
  if (!fallbackLocation && !detection_id) {
    return { error: 'location required without detection_id', status: 400 }
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL
  const apiKey      = process.env.VITE_SUPABASE_ANON_KEY
  const ebirdKey    = process.env.EBIRD_API_KEY

  // --- Core fetch ---
  const detection = detection_id
    ? await dbFetch(supabaseUrl, apiKey, `detections?id=eq.${detection_id}&${RANGE_OK}&select=*`)
    : null

  // A node detection's raw_label is "CommonName_ScientificName" (src/lib/speciesKey.js); a row with
  // only raw_label is named from its common-name part, as the client did before it stopped sending
  // these fields. A row with no name at all is refused rather than prompted as "undefined".
  const rawParts    = typeof detection?.raw_label === 'string' ? detection.raw_label.split('_') : []
  const rowSpecies  = (typeof detection?.species_name === 'string' ? detection.species_name.trim() : '')
    || (rawParts[0] || '').trim()
  const speciesName = rowSpecies || fallbackSpecies
  if (!speciesName) return { error: 'species name unavailable', status: 422 }
  const nodeId      = detection?.node_id

  // --- Parallel enrichment queries ---
  const [species, node] = await Promise.all([
    speciesName
      ? dbFetch(supabaseUrl, apiKey, `species?common_name=eq.${encodeURIComponent(speciesName)}&select=*`)
      : null,
    nodeId
      ? dbFetch(supabaseUrl, apiKey, `nodes?id=eq.${nodeId}&select=*`)
      : null,
  ])

  const [habitat, coOccurring, longitudinal, recentWindow] = await Promise.all([
    // Habitat context
    nodeId
      ? dbFetch(supabaseUrl, apiKey, `node_habitat?node_id=eq.${nodeId}&select=*`)
      : null,

    // Co-occurring species in same 15-min window
    detection?.detected_at && nodeId ? (async () => {
      const t = new Date(detection.detected_at)
      const lo = new Date(t - 15 * 60000).toISOString()
      const hi = new Date(t + 15 * 60000).toISOString()
      const rows = await dbFetch(supabaseUrl, apiKey,
        `detections?node_id=eq.${nodeId}&detected_at=gte.${lo}&detected_at=lte.${hi}&species_name=neq.${encodeURIComponent(speciesName)}&${RANGE_OK}&select=species_name&limit=10`,
        true)
      return [...new Set(rows.map(r => r.species_name).filter(Boolean))]
    })() : Promise.resolve([]),

    // Longitudinal: this species at this node in last 14 days + first ever detection
    speciesName && nodeId ? (async () => {
      const twoWeeks = new Date(Date.now() - 14 * 86400000).toISOString()
      const [recent, first, allRecent] = await Promise.all([
        dbFetch(supabaseUrl, apiKey,
          `detections?node_id=eq.${nodeId}&species_name=eq.${encodeURIComponent(speciesName)}&detected_at=gte.${twoWeeks}&${RANGE_OK}&select=detected_at&limit=200`,
          true),
        dbFetch(supabaseUrl, apiKey,
          `detections?node_id=eq.${nodeId}&species_name=eq.${encodeURIComponent(speciesName)}&${RANGE_OK}&select=detected_at&order=detected_at.asc&limit=1`),
        dbFetch(supabaseUrl, apiKey,
          `detections?node_id=eq.${nodeId}&detected_at=gte.${twoWeeks}&${RANGE_OK}&select=species_name&limit=500`,
          true),
      ])
      const uniqueSpecies = new Set(allRecent.map(d => d.species_name).filter(Boolean)).size
      const firstDate = first?.detected_at
        ? new Date(first.detected_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : null
      return { recentCount: recent.length, firstDate, uniqueSpecies }
    })() : Promise.resolve(null),

    // Most recent window ACI
    nodeId && detection?.detected_at ? (async () => {
      const t = new Date(detection.detected_at)
      const lo = new Date(t - 30 * 60000).toISOString()
      const hi = new Date(t + 5 * 60000).toISOString()
      return dbFetch(supabaseUrl, apiKey,
        `aci_logs?node_id=eq.${nodeId}&recorded_at=gte.${lo}&recorded_at=lte.${hi}&select=aci_score,time_category&order=recorded_at.desc&limit=1`)
    })() : Promise.resolve(null),
  ])

  // eBird (non-blocking, runs in parallel with everything above via the same Promise.all would be ideal
  // but depends on node coords — fetch after node is available)
  const coords = node?.location?.coordinates
  const ebird = (ebirdKey && coords)
    ? await getEbirdContext(coords[1], coords[0], ebirdKey, speciesName)
    : null

  // --- Resolve values ---
  const confPct        = Math.round((detection?.confidence ?? fallbackConf ?? 0) * 100)
  const isDawn         = detection?.dawn_chorus_window ?? detection?.is_dawn_chorus ?? fallbackDawn
  const aciScore       = recentWindow?.aci_score ?? detection?.aci_score ?? null
  const minutesFromSun = detection?.minutes_from_sunrise ?? null
  const season         = detection?.season ?? null
  const phenoWeek      = detection?.phenological_week ?? null
  const sciName        = species?.scientific_name || (rawParts[1] || '').trim() || fallbackSci || ''
  const locationLabel  = habitat?.notes?.split('.')[0] || node?.name || fallbackLocation
  if (!locationLabel) return { error: 'node location context required', status: 400 }

  // --- Build prompt ---
  const timingDesc = localTimeContext(detection?.detected_at || new Date().toISOString(), minutesFromSun)
    + (isDawn ? ' (dawn chorus active)' : '')

  const seasonDesc = season && phenoWeek
    ? `${season.replace(/_/g, ' ')} (phenological week ${phenoWeek})`
    : null

  const longitudinalDesc = longitudinal ? [
    longitudinal.recentCount > 0
      ? `This species has been detected ${longitudinal.recentCount} time${longitudinal.recentCount !== 1 ? 's' : ''} at this node in the past 14 days.`
      : `This appears to be a rare or first detection of this species at this node recently.`,
    longitudinal.firstDate ? `First recorded here on ${longitudinal.firstDate}.` : null,
    `${longitudinal.uniqueSpecies} unique species detected at this node in the past 14 days.`,
  ].filter(Boolean).join(' ') : null

  const habitatDesc = [
    node?.elevation_m && `Elevation: ${node.elevation_m} ${node.elevation_unit || 'ft'}`,
    habitat?.vegetation_structure && `Vegetation structure: ${habitat.vegetation_structure.replace(/_/g, ' ')}`,
    habitat?.dominant_vegetation && `Dominant plants: ${habitat.dominant_vegetation}`,
    habitat?.water_proximity && `Water proximity: ${habitat.water_proximity.replace(/_/g, ' ')}`,
    habitat?.disturbance_level && `Disturbance level: ${habitat.disturbance_level}`,
    habitat?.aspect && `Aspect: ${habitat.aspect}`,
  ].filter(Boolean).join('; ')

  const speciesDesc = [
    species?.guild && `Foraging guild: ${species.guild.replace(/_/g, ' ')}`,
    species?.migratory_status && `Migratory status: ${species.migratory_status.replace(/_/g, ' ')}`,
    species?.indicator_status && species.indicator_status !== 'none' && `Ecological indicator: ${species.indicator_status.replace(/_/g, ' ')}`,
    species?.sensitivity_flag && `Conservation sensitivity: flagged`,
    species?.family && `Family: ${species.family}`,
    species?.iucn_status && `IUCN: ${species.iucn_status}`,
  ].filter(Boolean).join('; ')

  const soundscapeDesc = [
    aciScore != null && `ACI ${aciScore} (${aciScore > 0.65 ? 'high' : aciScore > 0.5 ? 'moderate' : 'low'} soundscape complexity)`,
    coOccurring.length > 0 && `Co-detected in same window: ${coOccurring.join(', ')}`,
    isDawn && `Dawn chorus active`,
  ].filter(Boolean).join('; ')

  const ebirdDesc = ebird ? [
    `${ebird.richness} species observed within 25km in the past 7 days`,
    ebird.confirmed
      ? `This species confirmed in the area${ebird.daysSince != null ? ` (last eBird report: ${ebird.daysSince} day${ebird.daysSince !== 1 ? 's' : ''} ago)` : ''}`
      : `This species NOT in recent eBird reports for this area — potentially notable`,
    ebird.nearby.length > 0 && `Also recently reported nearby: ${ebird.nearby.join(', ')}`,
  ].filter(Boolean).join('. ') : null

  const prompt = `You are a field ecologist working with the Magora network — a long-term acoustic biodiversity monitoring initiative based at a node in ${locationLabel}. You've been watching what lives here across seasons. You write for people who are genuinely curious about the natural world but aren't biologists. Your job is to interpret a specific ecological moment, not describe a species in general terms. Think out loud. Be specific. Be curious. Never be generic. Write in plain prose using commas and periods; never use em-dashes.

DETECTION
Species: ${speciesName}${sciName ? ` (${sciName})` : ''}
Confidence: ${confPct}%${timingDesc ? `\nTiming: ${timingDesc}` : ''}${seasonDesc ? `\nSeason: ${seasonDesc}` : ''}

${speciesDesc ? `SPECIES PROFILE\n${speciesDesc}` : ''}

${soundscapeDesc ? `SOUNDSCAPE AT THIS MOMENT\n${soundscapeDesc}` : ''}

${habitatDesc ? `THIS PLACE — ${locationLabel}\n${habitatDesc}` : ''}

${ebirdDesc ? `REGIONAL PICTURE (eBird · 25km · last 7 days)\n${ebirdDesc}` : ''}

${longitudinalDesc ? `PATTERN AT THIS NODE\n${longitudinalDesc}` : ''}

Write 3–4 sentences that synthesize these layers into a genuine ecological story about this specific moment. Your response must:
- Infer what this animal is most likely doing RIGHT NOW based on its guild, the time, and the season — be specific and behavioral, not general
- Connect it to at least one concrete plant, insect, soil, or structural habitat relationship relevant to this location
- Assess whether this detection is expected, surprising, or ecologically significant — and briefly say why
- Weave in one thread from the pattern being built at this node over time
- Stay grounded in the data given, do not editorialize or make claims you cannot support from it
- Sound like genuine curiosity and field observation, never a field guide entry
- Never open with the species name or "This detection"`

  return { prompt }
}

// The rows /api/insight may store an insight on (insight write lockdown, spec 2026-11-23 §3.1).
// Each kind names the public read and the one service_role-only RPC its id may reach, so a session id
// can only ever be saved through set_session_insight, and so on.
export const KINDS = {
  mobile_detection: { view: 'public_mobile_detections', time: 'detected_at', rpc: 'set_detection_insight', idArg: 'detection_id' },
  listen_session: { view: 'public_listen_sessions', time: 'started_at', rpc: 'set_session_insight', idArg: 'session_id' },
  node_detection: { rpc: 'set_node_detection_insight', idArg: 'detection_id' },
}

const claudeError = (out, label) => {
  console.error(`Claude error (${label}):`, out.error)
  return { status: 502, body: { error: 'Claude API error' } }
}

// The prompt for a sanitised Listen. The server fetches the surrounding species itself, so a `nearby`
// sent by a caller is never used.
async function buildListenPrompt(input) {
  let nearby = null
  if (input.lat != null && input.lon != null) {
    const counts = await fetchSpeciesCounts(input.lat, input.lon)
    // An empty result is nothing to write about, the same as a failed lookup.
    nearby = counts.ok && counts.data.taxa.length ? nearbyPromptBlock(counts.data) : null
  }
  return buildMobileInsightPrompt({ ...input, nearby })
}

// An insight on a Listen the caller describes: a preview, or a Listen the server cannot use from its
// public view (spec 2026-12-26 §3.3). Signed-in users only, the fields reduced to the known
// vocabulary plus capped notes, and the text is never saved. The session is checked before any other
// request.
export async function insightFromCaller(body, req) {
  const caller = await verifyCaller(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, req,
    'Sign in to generate an insight for this Listen')
  if (caller.error) return { status: caller.status, body: { error: caller.error } }

  const clean = sanitizeListenRow(body, 'detected_at')
  if (!clean.ok) return { status: 400, body: { error: clean.reason } }
  // The sanitiser drops notes, so a public row never carries them; only the caller's are added back.
  // toWellFormed: the cut can split an emoji, and half of one is not valid text to send.
  const notes = typeof body.observer_notes === 'string' ? body.observer_notes.slice(0, NOTES_MAX).toWellFormed() : null
  const built = await buildListenPrompt({ ...clean.input, observer_notes: notes })
  if (built.error) return { status: 400, body: { error: built.error } }

  const out = await generateInsight(built.prompt)
  if (out.error) return claudeError(out, 'caller')
  return { status: 200, body: { insight: out.text } }
}

// A request with a `kind`. The server reads the public row itself with the anon key, and a stored
// insight is returned as is. A row it can use gets a prompt built only from that row, reduced to the
// known vocabulary, and the generated text is saved with the service-role key; every request field
// except `kind` and `id` is ignored there, and no sign-in is needed. A Listen it cannot use (private,
// unpublished, a failed read, or a row that fails the vocabulary check) goes to insightFromCaller. A
// node detection it cannot read is 404.
export async function insightForKind(body, req = {}) {
  const kind = body?.kind
  const id = body?.id
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind) || !isUuid(id)) {
    return { status: 400, body: { error: 'valid kind and uuid id required' } }
  }
  const spec = KINDS[kind]
  const supabaseUrl = process.env.VITE_SUPABASE_URL
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY
  const path = spec.view
    ? `${spec.view}?id=eq.${id}&select=*`
    : `detections?id=eq.${id}&${RANGE_OK}&select=id,insight`
  // dbFetch returns null on any failure, so a failed read is handled as an unreadable row.
  const row = await dbFetch(supabaseUrl, anonKey, path)

  if (row && typeof row.insight === 'string' && row.insight.trim() !== '') {
    return { status: 200, body: { insight: row.insight } }
  }

  let built
  if (spec.view) {
    const clean = row ? sanitizeListenRow(row, spec.time) : null
    if (!clean?.ok) return insightFromCaller(body, req)
    built = await buildListenPrompt(clean.input)
  } else {
    if (!row) return { status: 404, body: { error: 'detection not found' } }
    built = await buildNodeInsightPrompt({ detection_id: id })
  }
  if (built.error) return { status: built.status || 400, body: { error: built.error } }

  const out = await generateInsight(built.prompt)
  if (out.error) return claudeError(out, kind)
  if (typeof out.text === 'string' && out.text.trim() !== '') {
    await saveInsight(spec.rpc, { [spec.idArg]: id, insight_text: out.text })
  }
  return { status: 200, body: { insight: out.text } }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })
  const body = req.body !== null && typeof req.body === 'object' ? req.body : {}
  let out
  if ('kind' in body) out = await insightForKind(body, req)
  else if (body.mobile === true) out = await insightFromCaller(body, req)
  else out = { status: 400, body: { error: 'kind or mobile required' } }
  return res.status(out.status).json(out.body)
}
