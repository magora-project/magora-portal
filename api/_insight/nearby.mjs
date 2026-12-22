// Shared iNaturalist "nearby species" query, used by api/inat-nearby.js and the insight handler.
// Read-only, no auth. Uses /v1/observations/species_counts (aggregate), so there are no
// per-record coordinates in the result.
import { summarizeGroups } from '../../src/lib/inat.js'

const UA = 'Magora/0.1 (ecological intelligence network; github.com/magora-project)'

const cap = (s) => (typeof s === 'string' ? s.slice(0, 80) : null)

// Never throws. Resolves { ok: true, data } or { ok: false, status, error }.
export async function fetchSpeciesCounts(lat, lon, radiusKm = 5) {
  // Coarsen the query point to ~110m (3 decimals) — matches the public-view privacy
  // coarsening and lets Vercel's edge cache reuse responses for nearby captures.
  const qLat = Number(lat).toFixed(3)
  const qLon = Number(lon).toFixed(3)

  const url =
    'https://api.inaturalist.org/v1/observations/species_counts' +
    `?lat=${qLat}&lng=${qLon}&radius=${radiusKm}` +
    '&quality_grade=research&captive=false&per_page=200'

  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
    if (!r.ok) return { ok: false, status: 502, error: `iNaturalist error: ${r.status}` }
    const body = await r.json()
    const results = Array.isArray(body.results) ? body.results : []

    const taxa = results
      .map((row) => {
        const t = row.taxon || {}
        const photo = t.default_photo || {}
        return {
          id: t.id,
          name: t.name || null,
          common: t.preferred_common_name || null,
          iconic: t.iconic_taxon_name || 'Unknown',
          rank: t.rank || null,
          count: row.count || 0,
          threatened: !!t.threatened,
          photo: photo.square_url || photo.url || null,
          photo_attribution: photo.attribution || null,
          wikipedia: t.wikipedia_url || null,
        }
      })
      .filter((t) => t.name)

    // Group by iconic taxon so the UI can tell the "whole web" story.
    const groups = {}
    for (const t of taxa) {
      ;(groups[t.iconic] ||= []).push(t)
    }

    return {
      ok: true,
      data: {
        location: { lat: qLat, lon: qLon, radius_km: radiusKm },
        total_species: body.total_results ?? taxa.length,
        returned: taxa.length,
        taxa,
        groups,
        source: 'iNaturalist',
        attribution: 'Research-grade observations © the iNaturalist community (CC-licensed)',
      },
    }
  } catch (e) {
    return { ok: false, status: 500, error: e.message }
  }
}

// The bounded block the prompt carries: group counts and the top 20 taxa, strings cut to 80 chars.
export function nearbyPromptBlock(data) {
  const d = data || {}
  return {
    total_species: d.total_species,
    radius_km: d.location?.radius_km,
    groups: summarizeGroups(d.groups || {}).map((g) => ({ label: cap(g.label), count: g.count })),
    top: (Array.isArray(d.taxa) ? d.taxa : []).slice(0, 20).map((t) => ({
      common: cap(t.common),
      name: cap(t.name),
      iconic: t.iconic,
    })),
  }
}
