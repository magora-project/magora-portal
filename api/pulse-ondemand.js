// Pulse Agent v1 — interactive entry point (HTTP). v1.1: optional surface routing.
//
// POST { node_id, surface? }  where node_id is a UUID and surface is one of detection_card |
// listen_result | journal_entry | node_report | node_page_hero (default detection_card). The
// window is always the current UTC day; a `window` in the body is ignored. Cache-first (6h
// PULSE_ONDEMAND_TTL); returns the top-ranked pulse, a response-only `selection.per_surface`
// scoped to the requested surface, and `selected` — that surface's routed payload (null for node_report, whose ranked ids are
// already in `selection`). Returns { pulse: null, selection, selected: null } when there is
// nothing to say. Callers that ignore the newer fields still get `pulse` (the same top-1).
//
// Public: anyone may call it, so what it can write is bounded to the current day's pulses of an
// active node, through the SECURITY DEFINER upsert RPC. `selection` is response-only — no DB write.

import { pulseOnDemand } from './_pulse/core.js'
import { SURFACES, DEFAULT_SURFACE } from './_pulse/payload.js'
import { isUuid } from './_lib/params.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const nodeId = req.body?.node_id
  if (!isUuid(nodeId)) return res.status(400).json({ error: 'node_id must be a UUID' })

  const surface = req.body?.surface ?? DEFAULT_SURFACE
  if (typeof surface !== 'string') return res.status(400).json({ error: 'surface must be a string' })
  if (!SURFACES.includes(surface)) {
    return res.status(400).json({ error: `invalid surface '${surface}'; expected one of ${SURFACES.join(', ')}` })
  }

  try {
    const { pulse, selection, selected } = await pulseOnDemand(nodeId, surface)
    return res.status(200).json({ pulse, selection, selected })
  } catch (e) {
    console.error('pulse-ondemand error:', e.message)
    return res.status(500).json({ error: e.message })
  }
}
