test('nodeInsightRequest carries kind and id', () => {
  const d = { id: 'd1', node_id: 'n1', raw_label: 'American Robin_Turdus migratorius', confidence: 0.8 }
  const body = nodeInsightRequest(d, undefined)
  assert.equal(body.kind, 'node_detection')
  assert.equal(body.id, 'd1')
  assert.equal(body.detection_id, 'd1')
})

// Map page section loader (#64): each section applies its own query result as soon as that query
// settles, so one slow query delays only its own section.
// Run: node src/lib/mapSections.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createMapSectionLoader, nextNodes, nodeInsightRequest, MAP_SECTIONS, FEED_SECTIONS,
} from './mapSections.js'
import * as sections from './mapSections.js'

// Read through the namespace so a missing export fails its own tests, not the whole file.
const readTodaySpecies = (...a) => sections.readTodaySpecies(...a)
const todayQueries = (...a) => sections.todayQueries(...a)
const withoutAci = (...a) => sections.withoutAci(...a)
// The plan's values, as literals, so a changed export fails the pinning asserts below.
const TODAY_PAGE_SIZE = 1000
const TODAY_MAX_PAGES = 20

const never = () => new Promise(() => {})
const ok = data => () => Promise.resolve({ data, error: null })
const tick = () => new Promise(r => setTimeout(r, 0))

function allOk(overrides = {}) {
  return Object.fromEntries(MAP_SECTIONS.map(name => [name, overrides[name] ?? ok([name])]))
}

function recorder() {
  const applied = []
  const feed = []
  const loader = createMapSectionLoader({
    apply: (name, res) => applied.push([name, res]),
    onFeedSettled: results => feed.push(results),
  })
  return { applied, feed, loader }
}

test('a pending nodes query does not hold back the other sections or the feed', async () => {
  const { applied, feed, loader } = recorder()
  loader(allOk({ nodes: never }))
  await tick()
  assert.deepEqual(applied.map(([n]) => n).sort(), MAP_SECTIONS.filter(n => n !== 'nodes').sort())
  assert.equal(feed.length, 1, 'feed settles without waiting for nodes')
  assert.deepEqual(applied.find(([n]) => n === 'detections')[1], { data: ['detections'], error: null })
})

test('a pending feed query still lets the other feed sections apply', async () => {
  const { applied, feed, loader } = recorder()
  loader(allOk({ sessions: never }))
  await tick()
  assert.ok(applied.some(([n]) => n === 'detections'))
  assert.ok(applied.some(([n]) => n === 'mobile'))
  assert.ok(!applied.some(([n]) => n === 'sessions'))
  assert.equal(feed.length, 0, 'feed status waits for all three feed queries')
})

test('feed status reports each feed result in FEED_SECTIONS order', async () => {
  const { feed, loader } = recorder()
  const boom = new Error('boom')
  loader(allOk({ mobile: () => Promise.reject(boom) }))
  await tick()
  assert.deepEqual(FEED_SECTIONS, ['detections', 'mobile', 'sessions'])
  assert.equal(feed[0].length, 3)
  assert.equal(feed[0][0].error, null)
  assert.equal(feed[0][1].error, boom)
  assert.equal(feed[0][1].data, null)
})

test('a query that throws synchronously becomes an error result, not a crash', async () => {
  const { applied, loader } = recorder()
  const boom = new Error('sync')
  await loader(allOk({ aci: () => { throw boom } }))
  assert.deepEqual(applied.find(([n]) => n === 'aci')[1], { data: null, error: boom })
})

test('a result with no { data, error } shape is treated as an error', async () => {
  const { applied, loader } = recorder()
  await loader(allOk({ today: () => Promise.resolve(undefined) }))
  const res = applied.find(([n]) => n === 'today')[1]
  assert.equal(res.data, null)
  assert.ok(res.error instanceof Error)
})

test('an older refresh that settles after a newer one does not overwrite it', async () => {
  const { applied, feed, loader } = recorder()
  let resolveOld
  const oldDetections = () => new Promise(r => { resolveOld = r })
  loader(allOk({ detections: oldDetections }))          // refresh 1: detections slow
  await tick()
  await loader(allOk({ detections: ok(['new']) }))     // refresh 2 settles fully
  resolveOld({ data: ['old'], error: null })           // refresh 1's detections arrive late
  await tick()
  const dets = applied.filter(([n]) => n === 'detections').map(([, r]) => r.data)
  assert.deepEqual(dets, [['new']], 'stale detections dropped')
  const callbacks = feed.length
  assert.ok(callbacks > 0)
  assert.deepEqual(feed.at(-1)[0].data, ['new'], 'status describes the applied detections')
  resolveOld({ data: ['old'], error: null })
  await tick()
  assert.equal(feed.length, callbacks, 'a dropped result does not report a status')
})

test('feed status always describes the feed data on screen, across overlapping loads', async () => {
  // Codex's interleaving: load 1 detections/mobile succeed, sessions pending; load 2 detections
  // fail, its sessions pending; load 1's sessions then succeed.
  const { applied, feed, loader } = recorder()
  let resolveOldSessions
  loader(allOk({ sessions: () => new Promise(r => { resolveOldSessions = r }) }))
  await tick()
  const boom = new Error('detections down')
  loader(allOk({ detections: () => Promise.reject(boom), sessions: never }))
  await tick()
  resolveOldSessions({ data: ['sessions'], error: null })
  await tick()
  const shownDetections = applied.filter(([n]) => n === 'detections').at(-1)[1]
  assert.equal(shownDetections.error, boom, 'load 2 detections failure is on screen')
  assert.equal(feed.at(-1)[0].error, boom, 'status reports the detections failure on screen')
})

test('an older refresh may still apply a section the newer one has not reached', async () => {
  const { applied, loader } = recorder()
  let resolveOld
  loader(allOk({ aci: () => new Promise(r => { resolveOld = r }) }))
  await tick()
  loader(allOk({ aci: never }))
  resolveOld({ data: ['old'], error: null })
  await tick()
  assert.deepEqual(applied.filter(([n]) => n === 'aci').map(([, r]) => r.data), [['old']])
})

test('the returned promise resolves once every query has settled', async () => {
  const { applied, loader } = recorder()
  await loader(allOk())
  assert.equal(applied.length, MAP_SECTIONS.length)
})

test('a feed card whose node is not in the nodes list still gets an insight request (#60)', () => {
  const d = { id: 'd1', node_id: 'n-unlisted', species_name: null, raw_label: 'American Robin_Turdus migratorius', confidence: 0.8, is_dawn_chorus: false }
  const body = nodeInsightRequest(d, undefined)
  assert.equal(body.detection_id, 'd1', 'the server resolves the node from the detection')
  assert.equal(body.species_name, 'American Robin', 'common name, so the server species lookup matches')
  assert.equal(body.scientific_name, 'Turdus migratorius')
  assert.equal('location' in body, false, 'no location is invented for an unlisted node')
  assert.equal(nodeInsightRequest(d, { name: 'Pond' }).location, 'Pond')
  assert.equal(nodeInsightRequest(d, { name: 'Pond', habitat_type: 'Riparian' }).location, 'Riparian')
})

test('a failed nodes refresh keeps the last list; a successful one replaces it (#59)', () => {
  const prev = [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'n4' }]
  assert.equal(nextNodes(prev, { data: null, error: new Error('timeout') }), prev)
  assert.deepEqual(nextNodes(prev, { data: [{ id: 'n5', detections: [{ id: 'd' }] }], error: null }), [{ id: 'n5' }])
  assert.deepEqual(nextNodes(prev, { data: null, error: null }), [])
  assert.deepEqual(nextNodes(prev, { data: [], error: null }), [], 'an empty successful result replaces the list')
  assert.deepEqual(nextNodes([], { data: null, error: new Error('first load failed') }), [])
})

// #59 item 2: one key per species, whether a row carries species_name or only raw_label.
test('speciesKey: raw_label "Common_Scientific" keys to its common name', async () => {
  const { speciesKey } = await import('./mapSections.js')
  assert.equal(speciesKey({ species_name: 'American Robin' }), 'American Robin')
  assert.equal(speciesKey({ species_name: null, raw_label: 'American Robin_Turdus migratorius' }), 'American Robin')
  assert.equal(speciesKey({ species_name: 'American Robin', raw_label: 'American Robin_Turdus migratorius' }), 'American Robin')
  assert.equal(speciesKey({ raw_label: 'Engine' }), 'Engine', 'a raw label with no scientific part is its own key')
  assert.equal(speciesKey({ species_name: '', raw_label: '' }), '')
  assert.equal(speciesKey({}), '')
})

test('speciesKey merges a species split across species_name and raw_label rows', async () => {
  const { speciesKey } = await import('./mapSections.js')
  const rows = [
    { species_name: 'American Robin' },
    { species_name: null, raw_label: 'American Robin_Turdus migratorius' },
    { species_name: 'Song Sparrow' },
  ]
  assert.equal(new Set(rows.map(speciesKey)).size, 2)
})

// #59 item 1: a failed nodes refresh must not hide the Global/Following tabs.
test('nodeCountForTabs keeps the last good count when a nodes refresh fails', async () => {
  const { nodeCountForTabs } = await import('./mapSections.js')
  assert.equal(nodeCountForTabs(0, { data: [1, 2, 3, 4, 5], error: null }), 5)
  assert.equal(nodeCountForTabs(5, { data: null, error: new Error('down') }), 5, 'failure keeps the previous count')
  assert.equal(nodeCountForTabs(5, { data: [1], error: null }), 1, 'a successful smaller list still lowers it')
  assert.equal(nodeCountForTabs(0, { data: null, error: null }), 0)
})

test('showFeedTabs: enough nodes, or a signed-in user who follows something', async () => {
  const { showFeedTabs, MIN_NODES_FOR_TABS } = await import('./mapSections.js')
  assert.equal(MIN_NODES_FOR_TABS, 4)
  assert.equal(showFeedTabs({ nodeCount: 4, signedIn: false, followCount: 0 }), true)
  assert.equal(showFeedTabs({ nodeCount: 3, signedIn: false, followCount: 0 }), false)
  assert.equal(showFeedTabs({ nodeCount: 0, signedIn: true, followCount: 1 }), true)
  assert.equal(showFeedTabs({ nodeCount: 0, signedIn: false, followCount: 1 }), false, 'follows only count when signed in')
})

// Fake PostgREST client: records every chained call of every query and answers from an in-memory
// row list (sorted by id) honouring gt('id', x) and limit(n). afterQuery(n) runs after query n is
// answered; failAt (1-based) makes that query resolve an error.
function fakeClient(rows, { afterQuery, failAt } = {}) {
  const queries = []
  const client = {
    queries,
    from(table) {
      const q = { table, calls: [] }
      queries.push(q)
      const index = queries.length
      const b = {}
      for (const m of ['select', 'gte', 'or', 'gt', 'order', 'limit', 'range', 'eq']) {
        b[m] = (...args) => { q.calls.push([m, ...args]); return b }
      }
      b.then = (resolve, reject) => {
        let result
        if (failAt === index) {
          result = { data: null, error: new Error('db down') }
        } else {
          const gt = q.calls.find(c => c[0] === 'gt')
          const lim = q.calls.find(c => c[0] === 'limit')
          // ids are uuid-shaped strings, compared as text (Postgres orders lowercase-hex uuids the same way).
          let out = [...rows].sort((a, c) => (a.id < c.id ? -1 : a.id > c.id ? 1 : 0))
          if (gt) out = out.filter(r => r.id > gt[2])
          if (lim) out = out.slice(0, lim[1])
          result = { data: out.map(r => ({ ...r })), error: null }
        }
        if (afterQuery) afterQuery(index)
        return Promise.resolve(result).then(resolve, reject)
      }
      return b
    },
  }
  return client
}

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const makeRows = n => Array.from({ length: n }, (_, i) => ({ id: uid(i + 1), species_name: `s${i % 7}`, raw_label: `r${i % 7}` }))
const todayStart = new Date(2026, 11, 21, 0, 0, 0, 0)
const callsOf = (q, name) => q.calls.filter(c => c[0] === name)

test('readTodaySpecies pages by id with no offset', async () => {
  const client = fakeClient(makeRows(2500))
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(sections.TODAY_PAGE_SIZE, TODAY_PAGE_SIZE)
  assert.equal(res.error, null)
  assert.equal(res.data.length, 2500)
  assert.equal(client.queries.length, 3)
  client.queries.forEach((q, i) => {
    assert.equal(q.table, 'detections')
    assert.deepEqual(callsOf(q, 'order'), [['order', 'id', { ascending: true }]])
    assert.deepEqual(callsOf(q, 'limit'), [['limit', 1000]])
    assert.equal(callsOf(q, 'range').length, 0)
    assert.deepEqual(callsOf(q, 'gte').sort(), [
      ['gte', 'confidence', 0.3],
      ['gte', 'detected_at', todayStart.toISOString()],
    ])
    assert.deepEqual(callsOf(q, 'or'), [['or', 'range_status.is.null,range_status.neq.quarantined']])
    const cols = callsOf(q, 'select')[0][1].split(',').map(c => c.trim())
    assert.deepEqual([...cols].sort(), ['id', 'raw_label', 'species_name'])
    if (i === 0) assert.equal(callsOf(q, 'gt').length, 0)
  })
  assert.deepEqual(callsOf(client.queries[1], 'gt'), [['gt', 'id', uid(1000)]])
  assert.deepEqual(callsOf(client.queries[2], 'gt'), [['gt', 'id', uid(2000)]])
})

test('an exact multiple of the page size ends on an empty page', async () => {
  const client = fakeClient(makeRows(2000))
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(client.queries.length, 3)
  assert.equal(res.data.length, 2000)
})

test('an empty day is one query', async () => {
  const client = fakeClient([])
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(client.queries.length, 1)
  assert.deepEqual(res.data, [])
  assert.equal(res.error, null)
})

test('a row deleted between pages does not skip a later row', async () => {
  const rows = makeRows(1500)
  const client = fakeClient(rows, {
    afterQuery(n) {
      if (n === 1) rows.splice(rows.findIndex(r => r.id === uid(5)), 1)
    },
  })
  const res = await readTodaySpecies(client, todayStart, 0.3)
  const ids = new Set(res.data.map(r => r.id))
  for (let id = 1; id <= 1500; id++) {
    if (id !== 5) assert.ok(ids.has(uid(id)), `row ${id} present throughout must be read`)
  }
})

test('past the cap resolves an error', async () => {
  const client = fakeClient(makeRows(TODAY_MAX_PAGES * TODAY_PAGE_SIZE + 500))
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(sections.TODAY_MAX_PAGES, TODAY_MAX_PAGES)
  assert.equal(res.data, null)
  assert.ok(res.error instanceof Error)
  assert.match(res.error.message, /20/)
  assert.equal(client.queries.length, 21, '20 full pages, then one probe')
  const probe = client.queries[20]
  assert.deepEqual(callsOf(probe, 'limit'), [['limit', 1]])
  assert.deepEqual(callsOf(probe, 'gt'), [['gt', 'id', uid(TODAY_MAX_PAGES * TODAY_PAGE_SIZE)]])
  assert.deepEqual(callsOf(probe, 'gte').sort(), [
    ['gte', 'confidence', 0.3],
    ['gte', 'detected_at', todayStart.toISOString()],
  ])
  assert.deepEqual(callsOf(probe, 'or'), [['or', 'range_status.is.null,range_status.neq.quarantined']])
})

test('exactly the cap is a complete read', async () => {
  const client = fakeClient(makeRows(TODAY_MAX_PAGES * TODAY_PAGE_SIZE))
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(res.error, null)
  assert.equal(res.data.length, TODAY_MAX_PAGES * TODAY_PAGE_SIZE)
  assert.equal(client.queries.length, 21, '20 full pages, then one empty probe')
  assert.deepEqual(callsOf(client.queries[20], 'limit'), [['limit', 1]])
})

test('a failed probe resolves its error', async () => {
  const client = fakeClient(makeRows(TODAY_MAX_PAGES * TODAY_PAGE_SIZE), { failAt: 21 })
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(res.data, null)
  assert.equal(res.error.message, 'db down')
})

test('a query error resolves { data: null, error }', async () => {
  const client = fakeClient(makeRows(2500), { failAt: 2 })
  const res = await readTodaySpecies(client, todayStart, 0.3)
  assert.equal(res.data, null)
  assert.equal(res.error.message, 'db down')
  assert.equal(client.queries.length, 2)
})

test('todayQueries builds every section', async () => {
  const client = fakeClient(makeRows(3))
  const q = todayQueries(client, todayStart, 0.3)
  assert.deepEqual(Object.keys(q), MAP_SECTIONS)
  for (const name of MAP_SECTIONS) assert.equal(typeof q[name], 'function')
  const res = await q.today()
  assert.equal(res.data.length, 3)
  assert.equal(client.queries[0].table, 'detections')
  assert.deepEqual(callsOf(client.queries[0], 'order'), [['order', 'id', { ascending: true }]])
})

test('withoutAci keeps every section and never reads aci_logs', async () => {
  const tables = async q => {
    const client = fakeClient(makeRows(3))
    const built = q(client)
    const results = {}
    for (const name of MAP_SECTIONS) results[name] = await built[name]()
    return { tables: client.queries.map(x => x.table), results, built }
  }
  // Control: the full map does read aci_logs, so the absence below is the guard's doing.
  const full = await tables(c => todayQueries(c, todayStart, 0.3))
  assert.ok(full.tables.includes('aci_logs'))

  let original
  const lean = await tables(c => { original = todayQueries(c, todayStart, 0.3); return withoutAci(original) })
  assert.deepEqual(Object.keys(lean.built), MAP_SECTIONS)
  assert.ok(!lean.tables.includes('aci_logs'))
  assert.deepEqual(lean.results.aci, { data: [], error: null })
  // Every other section still sends its own query, and the map it was given is not changed.
  assert.deepEqual(lean.tables, full.tables.filter(t => t !== 'aci_logs'))
  assert.notEqual(original.aci, lean.built.aci)
})
