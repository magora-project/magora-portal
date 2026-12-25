import { speciesKey } from './speciesKey.js'
import { isHiddenSpecies } from './hiddenSpecies.js'

// The live feed, derived from the page's loaded data (moved unchanged out of MapPage so the v4
// Today page renders the same feed). Plain and pure: `minConfidence` is an argument because this
// module must load under node:test, which cannot import supabase.js.
//
// `tab` is the active tab, 'global' or 'following', after showFeedTabs (a hidden tab bar means
// 'global'). Returns:
//   items: { type: 'queued'|'node'|'mobile'|'session', ts, key, item|d|m|s }, newest first.
//   mobileFeed, sessionFeed: the confident, non-hidden Listens and sessions on any tab (the map's
//     amber markers use them too).
export function buildFeedItems({ detections, mobile, sessions, queued, tab, followedNodeIds, followedHandles, minConfidence }) {
  const followedSet = new Set(followedNodeIds)
  const followedHandleSet = new Set(followedHandles)
  const baseDetections = tab === 'following'
    ? detections.filter(d => followedSet.has(d.node_id))
    : detections
  // One card per species, on the same key as today's counts (speciesKey), so a species is not shown
  // twice when some of its rows only have raw_label.
  const dedupedDetections = baseDetections.filter((d, idx) => {
    const key = speciesKey(d) || ''
    if (isHiddenSpecies(key)) return false
    return baseDetections.findIndex(x => (speciesKey(x) || '') === key) === idx
  })

  // Mobile Listens with at least one confident, non-hidden ID (avoids empty cards).
  const mobileFeed = mobile.filter(m =>
    (m.species || []).some(s => s.confidence >= minConfidence && !isHiddenSpecies(s.common_name)))

  // Listen sessions with at least one confident, non-hidden ID. One card per outing
  // (public_listen_sessions aggregates species across the session's captures).
  const sessionFeed = sessions.filter(s =>
    (s.species || []).some(x => x.confidence >= minConfidence && !isHiddenSpecies(x.common_name)))

  const queuedFeed = queued.map(item => ({
    type: 'queued',
    ts: item.queued_at || item.detected_at,
    key: `q-${item.id}`,
    item,
  }))

  // Following-tab Listens: those posted by Listeners the user follows.
  const followedMobile = mobileFeed.filter(m => m.listener_handle && followedHandleSet.has(m.listener_handle))
  const followedSessions = sessionFeed.filter(s => s.listener_handle && followedHandleSet.has(s.listener_handle))

  // Unified, time-sorted feed. On Global, all Listens show; on Following, only
  // Listens from followed people (alongside followed places). Local queued listens
  // are shown alongside them.
  const items = (tab === 'following'
    ? [
        ...queuedFeed,
        ...dedupedDetections.map(d => ({ type: 'node', ts: d.detected_at, key: `n-${d.id}`, d })),
        ...followedMobile.map(m => ({ type: 'mobile', ts: m.detected_at, key: `m-${m.id}`, m })),
        ...followedSessions.map(s => ({ type: 'session', ts: s.started_at, key: `s-${s.id}`, s })),
      ]
    : [
        ...queuedFeed,
        ...dedupedDetections.map(d => ({ type: 'node', ts: d.detected_at, key: `n-${d.id}`, d })),
        ...mobileFeed.map(m => ({ type: 'mobile', ts: m.detected_at, key: `m-${m.id}`, m })),
        ...sessionFeed.map(s => ({ type: 'session', ts: s.started_at, key: `s-${s.id}`, s })),
      ]
  ).sort((a, b) => new Date(b.ts) - new Date(a.ts))

  return { items, mobileFeed, sessionFeed }
}
