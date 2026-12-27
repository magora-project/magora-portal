import { speciesKey } from './speciesKey.js'
import { isHiddenSpecies } from './hiddenSpecies.js'

// Pure selectors for the v4 Today page. No React, no supabase.

// Up to three { d, node } items: the newest visible detection per node on the local day of `now`
// (from its midnight up to, not including, the next one), newest first. Rows with a hidden species are
// dropped first, so a node whose rows are all hidden is skipped. A row dated after today (a node clock
// running ahead) is dropped too. The input need not be sorted; node is nodesById[d.node_id].
export function heardToday(detections, nodesById, now = new Date()) {
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
  const newest = new Map()
  for (const d of detections || []) {
    if (isHiddenSpecies(speciesKey(d))) continue
    const t = new Date(d.detected_at).getTime()
    if (!(t >= cutoff && t < nextMidnight)) continue
    const best = newest.get(d.node_id)
    if (!best || t > best.t) newest.set(d.node_id, { d, t })
  }
  return [...newest.values()]
    .sort((a, b) => b.t - a.t)
    .slice(0, 3)
    .map(({ d }) => ({ d, node: nodesById?.[d.node_id] }))
}

// The profile path for a node from the node index, or null when there is none. A detection whose node
// is not in the index (no plausible detection yet, so no map pin) gets no link, as in FeedCardV4.
export function nodeLink(node) {
  return node?.id ? `/node/${node.id}` : null
}

// The tab index a key moves focus to in a row of `count` tabs, from index `i`: ArrowRight/ArrowLeft wrap,
// Home and End jump to the ends. Null for any other key.
export function tabKeyTarget(key, i, count) {
  if (key === 'ArrowRight') return (i + 1) % count
  if (key === 'ArrowLeft') return (i - 1 + count) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}

// The line shown for a detection: the first sentence of its stored insight (voice: true), or
// "<species> · <timeLabel>" (voice: false) when it has none.
export function voiceLine(d, timeLabel) {
  const insight = typeof d?.insight === 'string' ? d.insight.trim() : ''
  if (insight) {
    const m = insight.match(/^[\s\S]*?[.!?](?=\s|$)/)
    return { text: (m ? m[0] : insight).trim(), voice: true }
  }
  return { text: `${speciesKey(d)} · ${timeLabel}`, voice: false }
}

// "<n> species heard across the network today" from { counts, unique }; null when todaySpecies is null.
export function speciesTodayGloss(todaySpecies) {
  if (!todaySpecies) return null
  return `${todaySpecies.unique} species heard across the network today`
}

// Splits the heard list into the now strip (first item or null), the cards (all of them) and
// whether it is quiet (nothing heard).
export function todayView(heard) {
  return { strip: heard[0] ?? null, cards: heard, quiet: heard.length === 0 }
}

// False when an insight is already stored, loading, or generated; true otherwise.
export function shouldGenerate(storedText, state) {
  return !(storedText || state?.loading || state?.text)
}

// Calls request() only when shouldGenerate(storedText, state).
export function onInsightClick(storedText, state, request) {
  if (shouldGenerate(storedText, state)) request()
}
