import { parseCoord } from './_lib/params.js'

export default async function handler(req, res) {
  // Only a found list may be cached, so every other answer keeps this.
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' })

  const latitude = parseCoord(req.query.lat, 90)
  const longitude = parseCoord(req.query.lon, 180)
  if (latitude === null || longitude === null) {
    return res.status(400).json({ error: 'lat and lon must be decimal degrees' })
  }
  // About 1 km, against a 50 km search radius (spec 2026-12-26 §3.4).
  const lat = Number(latitude.toFixed(2))
  const lon = Number(longitude.toFixed(2))

  const ebirdKey = process.env.EBIRD_API_KEY
  if (!ebirdKey) return res.status(500).json({ error: 'eBird API key not configured' })

  try {
    const r = await fetch(
      `https://api.ebird.org/v2/data/obs/geo/recent?lat=${lat}&lng=${lon}&dist=50&maxResults=10000&back=30`,
      { headers: { 'X-eBirdApiToken': ebirdKey } }
    )
    if (!r.ok) return res.status(502).json({ error: `eBird error: ${r.status}` })
    const obs = await r.json()
    if (!Array.isArray(obs) || obs.length === 0) {
      return res.status(200).json({ species: [], count: 0 })
    }
    const seen = new Map()
    for (const o of obs) {
      if (o.speciesCode && o.comName && !seen.has(o.speciesCode)) {
        seen.set(o.speciesCode, o.comName)
      }
    }
    const species = [...seen.values()]
    if (species.length > 0) res.setHeader('Cache-Control', 'public, s-maxage=86400')
    return res.status(200).json({ species, count: species.length })
  } catch (e) {
    // The message can quote the request's headers, which hold the key.
    console.error('regional species lookup failed:', e.name)
    return res.status(500).json({ error: 'Could not load regional species' })
  }
}
