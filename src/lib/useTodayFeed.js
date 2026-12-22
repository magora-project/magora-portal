import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase, MIN_CONFIDENCE } from './supabase'
import { useAuth } from './auth'
import { postInsight } from './insightClient'
import { useEcosystemInsight, useSessionInsight } from './useEcosystemInsight'
import { subscribeQueuedListens } from './listenQueue'
import { createMapSectionLoader, nextNodes, nodeCountForTabs, nodeInsightRequest, showFeedTabs, todayQueries } from './mapSections'
import { countSpecies } from './speciesKey'
import { buildFeedItems } from './feedItems'

// The live feed's data, moved unchanged out of MapPage so the v4 Today page reads the same
// queries, per-section settling (#64) and 30-second polling. `withAci` sends the ACI read; only
// MapPage shows it, so without it `aciLogs` stays [] and no aci_logs request is made.
export function useTodayFeed({ withAci = false } = {}) {
  const [aciLogs, setAciLogs] = useState([])
  const [detections, setDetections] = useState([])
  const [mobileDetections, setMobileDetections] = useState([])
  const [sessions, setSessions] = useState([])
  const [nodes, setNodes] = useState([])
  const [tabsNodeCount, setTabsNodeCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [partialFeedError, setPartialFeedError] = useState(false)
  const [wikiData, setWikiData] = useState({})
  const [insights, setInsights] = useState({})
  // Mobile-Listen ecosystem insight (state + generation + open-in-modal), shared
  // with the field journal via useEcosystemInsight. Kept separate from the node
  // `insights` map above, which the node DetectionCards use.
  const mobileInsight = useEcosystemInsight()
  const sessionInsight = useSessionInsight()
  // { counts, unique } for today's detections, keyed by speciesKey; null if the query failed.
  const [todaySpecies, setTodaySpecies] = useState(null)
  const [queuedListens, setQueuedListens] = useState([])
  const fetchedWiki = useRef(new Set())
  const { user } = useAuth()
  const [tab, setTab] = useState('global')
  const [followedIds, setFollowedIds] = useState([])
  const [followedHandles, setFollowedHandles] = useState([])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!user) { setFollowedIds([]); return }
    // Journal follows (Task D): RLS returns only the viewer's own rows, so this
    // is the set of nodes whose journal activity belongs in the Following feed.
    supabase.from('journal_follows').select('node_id')
      .then(({ data }) => setFollowedIds((data || []).map(r => r.node_id)))
  }, [user])

  // Followed Listeners (people) → their handles, to surface their Listens in the
  // Following feed alongside followed places.
  useEffect(() => {
    async function loadFollowedListeners() {
      if (!user) { setFollowedHandles([]); return }
      const { data } = await supabase.from('listener_follows').select('followed_id')
      const ids = (data || []).map(r => r.followed_id)
      if (ids.length === 0) { setFollowedHandles([]); return }
      const { data: ls } = await supabase.from('listeners').select('handle').in('id', ids)
      setFollowedHandles((ls || []).map(l => l.handle).filter(Boolean))
    }
    loadFollowedListeners()
  }, [user])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!user) { setQueuedListens([]); return }
    const unsubscribe = subscribeQueuedListens(items => {
      setQueuedListens(items.filter(item => item.user_id === user.id))
    })
    return unsubscribe
  }, [user])

  // Applies one section's { data, error } result. Created once: it only calls state setters.
  // One loader per mounted page, never per render: its generation counter is what drops an
  // older overlapping poll's late result.
  const [loadSections] = useState(() => createMapSectionLoader({
    apply(name, res) {
      if (name === 'nodes') {
        setTabsNodeCount(prev => nodeCountForTabs(prev, res))
        if (res.error) console.warn('MapPage nodes query failed; keeping the last node list:', res.error)
        setNodes(prev => nextNodes(prev, res))
      } else if (name === 'today') {
        setTodaySpecies(countSpecies(res.error ? null : (res.data || [])))
      } else {
        const rows = res.error ? [] : (res.data || [])
        if (name === 'detections') setDetections(rows)
        else if (name === 'mobile') setMobileDetections(rows)
        else if (name === 'sessions') setSessions(rows)
        else if (name === 'aci') setAciLogs(rows)
      }
    },
    // The feed's error banner and loading state wait for the three feed sources only, never for
    // nodes, aci or today.
    onFeedSettled(feedResults) {
      const feedErrors = feedResults.filter(res => res.error)
      if (feedErrors.length > 0 && feedErrors.length < 3) {
        console.warn('MapPage feed section failed:', feedErrors.map(res => res.error))
      }
      setPartialFeedError(feedErrors.length > 0 && feedErrors.length < 3)
      setError(feedErrors.length === 3)
      setLoading(false)
    },
  }))

  const fetchData = useCallback(() => {
    // Local midnight, not UTC — UTC midnight is ~5-6pm Mountain, which made the
    // "species today" count roll over in the afternoon.
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)

    // Each section updates as soon as its own query settles (#64), so a slow nodes query no
    // longer holds the feed, the species count and the ACI logs on their loading state.
    const queries = todayQueries(supabase, todayStart, MIN_CONFIDENCE)
    // Without the ACI read, the loader still gets every MAP_SECTIONS entry; this one sends nothing.
    if (!withAci) queries.aci = () => Promise.resolve({ data: [], error: null })
    loadSections(queries)
  }, [loadSections, withAci])

  useEffect(() => {
    fetchData()
    const interval = setInterval(fetchData, 30000)
    return () => clearInterval(interval)
  }, [fetchData])

  useEffect(() => {
    const uniqueSpecies = [...new Set(detections.map(d => d.species_name).filter(Boolean))]
    uniqueSpecies.forEach(name => {
      if (fetchedWiki.current.has(name)) return
      fetchedWiki.current.add(name)

      fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(name)}`)
        .then(r => r.json())
        .then(data => {
          setWikiData(prev => ({
            ...prev,
            [name]: {
              ...prev[name],
              fact: data.extract ? data.extract.split('.')[0] + '.' : null,
              img: data.thumbnail?.source || null,
              loaded: true,
            }
          }))
        })
        .catch(() => {
          setWikiData(prev => ({ ...prev, [name]: { ...prev[name], fact: null, loaded: true } }))
        })
    })
  }, [detections])

  const nodeById = Object.fromEntries(nodes.map(n => [n.id, n]))

  async function requestNodeInsight(d) {
    setInsights(prev => ({ ...prev, [d.id]: { loading: true } }))
    try {
      const text = await postInsight(nodeInsightRequest(d, nodeById[d.node_id]), { fetch: window.fetch.bind(window) })
      setInsights(prev => ({ ...prev, [d.id]: { text } }))
      // The server stores the insight on the public row; the next viewer reads it.
    } catch {
      setInsights(prev => ({ ...prev, [d.id]: { error: true } }))
    }
  }

  // The error state's "Try again": show loading, then fetch once now (the 30-second timer keeps running).
  function retry() {
    setLoading(true)
    fetchData()
  }

  // Following tab gates on the "empty room" problem: hidden until the network is
  // big enough to follow, or the signed-in user already follows something. Judged by
  // the last successful node count, so a failed nodes refresh can't switch the feed (#59).
  const showTabs = showFeedTabs({
    nodeCount: tabsNodeCount,
    signedIn: !!user,
    followCount: followedIds.length + followedHandles.length,
  })
  const activeTab = showTabs ? tab : 'global'
  const feed = buildFeedItems({
    detections,
    mobile: mobileDetections,
    sessions,
    queued: queuedListens,
    tab: activeTab,
    followedNodeIds: followedIds,
    followedHandles,
    minConfidence: MIN_CONFIDENCE,
  })

  return {
    nodes,
    nodeById,
    detections,
    // The raw Listen and session rows (stable between loads), for callers that memoize on them.
    mobileDetections,
    sessions,
    aciLogs,
    todaySpecies,
    wikiData,
    loading,
    error,
    partialFeedError,
    showTabs,
    tab,
    // The tab the feed was built for: `tab`, or 'global' while the tabs are hidden.
    activeTab,
    setTab,
    feed,
    nodeInsights: insights,
    requestNodeInsight,
    mobileInsight,
    sessionInsight,
    retry,
  }
}
