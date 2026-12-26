// buildFeedItems: the live feed derivation moved out of MapPage (v4 Today plan, Task 3).

import test from 'node:test'
import assert from 'node:assert/strict'
import * as feed from './feedItems.js'

// Read through the namespace so a missing export fails its own tests, not the whole file.
const buildFeedItems = (...a) => feed.buildFeedItems(...a)

const node = (id, node_id, species_name, detected_at) => ({ id, node_id, species_name, detected_at })
const listen = (id, detected_at, listener_handle, species) => ({ id, detected_at, listener_handle, species })
const session = (id, started_at, listener_handle, species) => ({ id, started_at, listener_handle, species })
const jay = [{ common_name: "Steller's Jay", confidence: 0.9 }]

const input = (over = {}) => ({
  detections: [],
  mobile: [],
  sessions: [],
  queued: [],
  tab: 'global',
  followedNodeIds: [],
  followedHandles: [],
  minConfidence: 0.3,
  ...over,
})

test('global shows all four sources newest first', () => {
  const { items } = buildFeedItems(input({
    detections: [node('d1', 'n1', 'American Robin', '2026-12-21T10:00:00Z')],
    mobile: [listen('m1', '2026-12-21T12:00:00Z', 'ana', jay)],
    sessions: [session('s1', '2026-12-21T11:00:00Z', 'bo', jay)],
    queued: [{ id: 'q1', queued_at: '2026-12-21T13:00:00Z' }],
  }))
  assert.deepEqual(items.map(i => i.key), ['q-q1', 'm-m1', 's-s1', 'n-d1'])
  assert.deepEqual(items.map(i => i.type), ['queued', 'mobile', 'session', 'node'])
})

test('following keeps followed nodes, followed handles and queued items only', () => {
  const { items, mobileFeed, sessionFeed } = buildFeedItems(input({
    tab: 'following',
    followedNodeIds: ['n1'],
    followedHandles: ['ana'],
    detections: [
      node('d1', 'n1', 'American Robin', '2026-12-21T10:00:00Z'),
      node('d2', 'n2', 'Song Sparrow', '2026-12-21T10:05:00Z'),
    ],
    mobile: [
      listen('m1', '2026-12-21T12:00:00Z', 'ana', jay),
      listen('m2', '2026-12-21T12:01:00Z', 'cy', jay),
      listen('m3', '2026-12-21T12:02:00Z', null, jay),
    ],
    sessions: [
      session('s1', '2026-12-21T11:00:00Z', 'ana', jay),
      session('s2', '2026-12-21T11:01:00Z', 'cy', jay),
    ],
    queued: [{ id: 'q1', detected_at: '2026-12-21T09:00:00Z' }],
  }))
  assert.deepEqual(items.map(i => i.key), ['m-m1', 's-s1', 'n-d1', 'q-q1'])
  // The marker lists are not narrowed by the tab: the map shows every confident Listen.
  assert.deepEqual(mobileFeed.map(m => m.id), ['m1', 'm2', 'm3'])
  assert.deepEqual(sessionFeed.map(s => s.id), ['s1', 's2'])
})

test('a hidden species and a repeated species key are dropped', () => {
  const { items } = buildFeedItems(input({
    detections: [
      node('d1', 'n1', 'American Robin', '2026-12-21T10:03:00Z'),
      node('d2', 'n1', 'Human vocal', '2026-12-21T10:02:00Z'),
      // Same key as d1 through raw_label only: speciesKey gives "American Robin".
      { id: 'd3', node_id: 'n2', species_name: null, raw_label: 'American Robin_Turdus migratorius', detected_at: '2026-12-21T10:01:00Z' },
      node('d4', 'n2', 'Gunshot', '2026-12-21T10:00:00Z'),
    ],
  }))
  assert.deepEqual(items.map(i => i.key), ['n-d1'], 'first occurrence kept, hidden and repeated dropped')
})

test('a Listen or session with no confident non-hidden species is dropped', () => {
  const { items, mobileFeed, sessionFeed } = buildFeedItems(input({
    mobile: [
      listen('m1', '2026-12-21T12:00:00Z', 'ana', [{ common_name: 'Blue Jay', confidence: 0.1 }]),
      listen('m2', '2026-12-21T12:01:00Z', 'ana', [{ common_name: 'Human vocal', confidence: 0.9 }]),
      listen('m3', '2026-12-21T12:02:00Z', 'ana', null),
      listen('m4', '2026-12-21T12:03:00Z', 'ana', [{ common_name: 'Blue Jay', confidence: 0.3 }]),
    ],
    sessions: [
      session('s1', '2026-12-21T11:00:00Z', 'ana', [{ common_name: 'Gunshot', confidence: 0.95 }]),
      session('s2', '2026-12-21T11:01:00Z', 'ana', jay),
    ],
  }))
  assert.deepEqual(mobileFeed.map(m => m.id), ['m4'], 'confidence at the floor counts')
  assert.deepEqual(sessionFeed.map(s => s.id), ['s2'])
  assert.deepEqual(items.map(i => i.key), ['m-m4', 's-s2'])
})

test('items carry the current key and ts fields', () => {
  const d = node('d1', 'n1', 'American Robin', '2026-12-21T10:00:00Z')
  const m = listen('m1', '2026-12-21T09:00:00Z', 'ana', jay)
  const s = { ...session('s1', '2026-12-21T08:00:00Z', 'ana', jay), detected_at: '2026-12-21T23:00:00Z' }
  const q1 = { id: 'q1', queued_at: '2026-12-21T07:00:00Z', detected_at: '2026-12-21T23:30:00Z' }
  const q2 = { id: 'q2', detected_at: '2026-12-21T06:00:00Z' }
  const { items } = buildFeedItems(input({ detections: [d], mobile: [m], sessions: [s], queued: [q1, q2] }))
  assert.deepEqual(items, [
    { type: 'node', ts: d.detected_at, key: 'n-d1', d },
    { type: 'mobile', ts: m.detected_at, key: 'm-m1', m },
    { type: 'session', ts: s.started_at, key: 's-s1', s },
    { type: 'queued', ts: q1.queued_at, key: 'q-q1', item: q1 },
    { type: 'queued', ts: q2.detected_at, key: 'q-q2', item: q2 },
  ])
})
