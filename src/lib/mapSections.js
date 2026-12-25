import { speciesKey } from './speciesKey.js'

// Map page data loading (#64). Each section's query applies its result as soon as that query
// settles, so a slow query (say, nodes) delays only its own section instead of the whole page.

export const MAP_SECTIONS = ['nodes', 'detections', 'aci', 'today', 'mobile', 'sessions']
// The three sources behind the live feed. Their combined outcome decides the feed's error banner.
export const FEED_SECTIONS = ['detections', 'mobile', 'sessions']

// The /api/insight body for a feed card. The server loads the detection, and its node, by
// detection_id (api/insight.js buildNodeInsightPrompt), so a card can ask for an insight even when
// its node is not in the map's nodes list (#60). The nodes list holds only nodes with a plausible
// detection, while the feed also shows unchecked ones, and cards can arrive before the list. The
// node's habitat or name goes in `location` only when the card has it; the server prefers the
// node it loads anyway, and uses `location` only when that node has no name or habitat notes.
export function nodeInsightRequest(d, node) {
  const body = {
    kind:            'node_detection',
    id:              d.id,
    detection_id:    d.id,
    // The common name, so the server's species lookup (by common_name) matches a raw_label-only row.
    species_name:    speciesKey(d) || d.raw_label,
    scientific_name: d.raw_label?.split('_')[1] || '',
    confidence:      d.confidence,
    is_dawn_chorus:  d.is_dawn_chorus,
  }
  const location = node?.habitat_type || node?.name
  if (location) body.location = location
  return body
}

// The nodes list after a nodes query settles. A failed refresh keeps the last list that loaded, so
// a transient error does not empty the map, and does not hide the Global/Following tabs and switch
// a viewer on Following back to Global (#59). The embedded `detections` existence probe is dropped,
// so a node keeps the shape the rest of the page (and NodePage) expects.
export function nextNodes(prev, res) {
  if (res.error) return prev
  return (res.data || []).map(row => {
    const node = { ...row }
    delete node.detections
    return node
  })
}

// Turns any outcome into a { data, error } result: a rejection, a synchronous throw, or a value
// that is not a result object all become { data: null, error }.
function settle(run) {
  return Promise.resolve()
    .then(run)
    .then(
      res => (res && typeof res === 'object' && 'error' in res)
        ? res
        : { data: null, error: new Error('query returned no { data, error } result') },
      reason => ({ data: null, error: reason }),
    )
}

// apply(name, result): called as soon as a section's query settles, unless the result is stale.
// onFeedSettled(results): the feed's status, as the FEED_SECTIONS results currently applied, in
//   FEED_SECTIONS order. Called after each applied feed result once every feed section has one, so
//   the status always describes the feed data on screen, never a discarded result.
// The page refreshes on a timer, so loads can overlap. A result from an older load is dropped if a
// newer load has already applied that section, so a late slow response never overwrites fresher
// data.
//
// Returns load(queries), where queries maps every MAP_SECTIONS name to a function that starts the
// query and returns a promise or thenable of { data, error }. load's promise resolves when every
// query has settled; callers do not need to wait for it.
export function createMapSectionLoader({ apply, onFeedSettled }) {
  let generation = 0
  const appliedGen = {}
  const appliedFeed = {}

  return function load(queries) {
    const gen = ++generation
    const results = MAP_SECTIONS.map(name => settle(queries[name]).then(res => {
      if (gen <= (appliedGen[name] ?? 0)) return
      appliedGen[name] = gen
      apply(name, res)
      if (!FEED_SECTIONS.includes(name)) return
      appliedFeed[name] = res
      if (FEED_SECTIONS.every(n => n in appliedFeed)) onFeedSettled(FEED_SECTIONS.map(n => appliedFeed[n]))
    }))
    return Promise.all(results).then(() => {})
  }
}

// speciesKey lives in speciesKey.js (one definition for counts, dedupe and insight requests, #59);
// re-exported here for existing importers.
export { speciesKey }

// The Global/Following tabs stay hidden until the network has enough places to follow, or the
// signed-in viewer already follows something.
export const MIN_NODES_FOR_TABS = 4

export function showFeedTabs({ nodeCount, signedIn, followCount }) {
  return nodeCount >= MIN_NODES_FOR_TABS || (signedIn && followCount > 0)
}

// The node count the tabs are judged by (#59). A failed nodes refresh keeps the last good count,
// so a transient map failure cannot hide the tabs and switch a viewer's Following feed to Global.
export function nodeCountForTabs(previous, res) {
  if (res.error) return previous
  return (res.data || []).length
}

// PostgREST silently caps one response at 1,000 rows, so the `today` species read pages by id
// (keyset, never offsets: a row deleted between pages cannot shift a later row out of the window).
export const TODAY_PAGE_SIZE = 1000
export const TODAY_MAX_PAGES = 20

// Today's detections, one { species_name, raw_label } row each (plus the id used as the keyset).
// Never rejects: a query error, or a day that needs more than TODAY_MAX_PAGES pages, resolves
// { data: null, error } so the caller shows "unknown" rather than a silently truncated count.
// After TODAY_MAX_PAGES full pages, one more query of limit(1) on the same filters decides: no
// row means the read was complete (exactly TODAY_MAX_PAGES * TODAY_PAGE_SIZE rows), a row means
// the cap was passed.
export async function readTodaySpecies(supabase, todayStart, minConfidence) {
  const rows = []
  let lastId = null
  try {
    for (let page = 0; page <= TODAY_MAX_PAGES; page++) {
      const probe = page === TODAY_MAX_PAGES
      let q = supabase.from('detections').select('id, species_name, raw_label')
        .gte('confidence', minConfidence)
        .gte('detected_at', todayStart.toISOString())
        // Range gate: keep quarantined range false-positives out of the count (null-safe, fail-open).
        .or('range_status.is.null,range_status.neq.quarantined')
      if (lastId !== null) q = q.gt('id', lastId)
      const { data, error } = await q.order('id', { ascending: true }).limit(probe ? 1 : TODAY_PAGE_SIZE)
      if (error) return { data: null, error }
      const batch = data || []
      if (probe) {
        if (batch.length === 0) return { data: rows, error: null }
        break
      }
      rows.splice(rows.length, 0, ...batch)
      if (batch.length < TODAY_PAGE_SIZE) return { data: rows, error: null }
      lastId = batch[batch.length - 1].id
    }
    return {
      data: null,
      error: new Error(`today species read needs more than ${TODAY_MAX_PAGES} pages of ${TODAY_PAGE_SIZE} rows (cap reached)`),
    }
  } catch (error) {
    return { data: null, error }
  }
}

// The queries behind every MAP_SECTIONS name, for the map's load. `supabase` and `minConfidence`
// are arguments because this module must load under node:test, which cannot import supabase.js.
export function todayQueries(supabase, todayStart, minConfidence) {
  return {
    // All nodes that have SPOKEN, regardless of whether they still are.
    //
    // Two different rules live in this one query, and they pull in opposite directions:
    //
    //   * A node that stops listening is LABELLED offline, never hidden. The place was
    //     genuinely listened to and its record stays reachable. Filtering by is_active here
    //     would have made "mark it offline" mean "delete it from view" — the opposite of
    //     labelling — and would strand its page with no way in. So: no is_active filter.
    //
    //   * A node that has NEVER spoken is not yet a place on the map. Registration is
    //     self-serve, so anyone signed in can create a node row; without this, the map fills
    //     with empty pins for hardware that was never built. A place earns its pin by
    //     speaking.
    //
    // `detections!inner(...)` makes this an inner join, so a node with no matching detection
    // is dropped from the result entirely. `range_status = 'plausible'` reuses the
    // Range-Validity Gate, so a node that only ever posts implausible garbage never goes
    // public either. The embedded limit keeps the payload to one throwaway row per node —
    // it's an existence test, not data we use.
    //
    // The steward's own view is unaffected: NodePage and JournalPage query `nodes` directly,
    // so a freshly-registered node is fully visible to its owner from the moment it exists.
    nodes: () => supabase.from('nodes')
      .select('*, detections!inner(id)')
      .eq('detections.range_status', 'plausible')
      .limit(1, { foreignTable: 'detections' }),
    detections: () => supabase.from('detections')
      .select('*, species(guild, migratory_status, indicator_status, sensitivity_flag)')
      .gte('confidence', minConfidence)
      // Range gate: keep quarantined range false-positives off the live feed (null-safe → fail-open).
      .or('range_status.is.null,range_status.neq.quarantined')
      .order('detected_at', { ascending: false }).limit(50),
    aci: () => supabase.from('aci_logs').select('*').order('recorded_at', { ascending: false }).limit(10),
    // Paged by id: one PostgREST query would be silently capped at 1,000 rows.
    today: () => readTodaySpecies(supabase, todayStart, minConfidence),
    mobile: () => supabase.from('public_mobile_detections').select('*').order('detected_at', { ascending: false }).limit(50),
    sessions: () => supabase.from('public_listen_sessions').select('*').order('started_at', { ascending: false }).limit(50),
  }
}

// A copy of a section query map whose ACI read sends nothing and settles empty, for a page that shows
// no ACI. The loader still gets every MAP_SECTIONS entry, so it settles all of them.
export function withoutAci(queries) {
  return { ...queries, aci: () => Promise.resolve({ data: [], error: null }) }
}
