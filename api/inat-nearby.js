// Ambient nearby iNaturalist search (iNat Integration — Tier 0 / "the surrounding wild").
// Read-only, no auth: iNat's read endpoints are unauthenticated. Returns the deduped,
// research-grade species verified near a point, grouped by iconic taxon (birds, mammals,
// plants, insects, fungi...) so the app can show the whole local web, not just birds.
//
// Uses /v1/observations/species_counts (aggregate) rather than raw observations, which
// also sidesteps iNat's obscured-coordinate privacy handling — there are no per-record
// coordinates in an aggregate species list.
//
// See vault: 01 - Project Brain / 🌿 iNaturalist Integration (Tier 0 / Step 0).

import { fetchSpeciesCounts } from './_insight/nearby.mjs'

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' })

  const { lat, lon } = req.query
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' })

  const latN = Number(lat)
  const lonN = Number(lon)
  if (!Number.isFinite(latN) || !Number.isFinite(lonN)) {
    return res.status(400).json({ error: 'lat and lon must be numbers' })
  }

  // Radius in km, tunable; clamp to a sane range (iNat caps at ~sanity anyway).
  const radiusKm = Math.min(Math.max(Number(req.query.radius) || 5, 1), 50)

  const result = await fetchSpeciesCounts(latN, lonN, radiusKm)
  if (!result.ok) return res.status(result.status).json({ error: result.error })

  // Cache at the edge for a day — research-grade nearby life changes slowly, and the
  // query point is already coarsened so many captures share a cache key.
  res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800')

  return res.status(200).json(result.data)
}
