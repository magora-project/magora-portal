import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { LABELS_TEXT, LABELS_SOURCE } from './birdnet-labels.mjs'
import { labelFor } from './labels.mjs'
import { sanitizeListenRow } from './vocabulary.mjs'

const base = (over = {}) => ({
  species: [{ common_name: 'American Robin', confidence: 0.9 }],
  lat: 40.1, lon: -105.2, tz_offset: -7,
  habitat_type: 'Forest', canopy_cover: 'Partial', water_present: true, disturbance_level: 'Low',
  detected_at: '2026-11-04T15:00:00Z',
  ...over,
})

test('the embedded label text matches its recorded sha256', () => {
  assert.equal(createHash('sha256').update(LABELS_TEXT).digest('hex'), LABELS_SOURCE.sha256)
})

test('labelFor matches exactly', () => {
  assert.deepEqual(labelFor('American Robin'), { common_name: 'American Robin', scientific_name: 'Turdus migratorius' })
  assert.equal(labelFor('american robin'), null)
  assert.equal(labelFor('Visit spam.example'), null)
  assert.equal(labelFor(''), null)
})

test('labels with an apostrophe or hyphen match exactly', () => {
  assert.notEqual(labelFor("Cooper's Hawk"), null)
  assert.notEqual(labelFor('Black-capped Chickadee'), null)
})

test('species entries are rebuilt from the list', () => {
  const r = sanitizeListenRow(base({
    species: [
      { common_name: 'American Robin', scientific_name: 'Fake sci', confidence: 0.9, note: 'spam' },
      { common_name: 'Visit spam.example', confidence: 0.99 },
    ],
  }), 'detected_at')
  assert.deepEqual(r.input.species, [{ common_name: 'American Robin', scientific_name: 'Turdus migratorius', confidence: 0.9 }])
})

test('the confidence floor and hidden species apply', () => {
  const r = sanitizeListenRow(base({
    species: [
      { common_name: 'American Robin', confidence: 0.29 },
      { common_name: 'Dog', confidence: 0.9 },
      { common_name: 'American Robin', confidence: 0.30 },
    ],
  }), 'detected_at')
  assert.deepEqual(r.input.species.map(s => s.confidence), [0.30])
})

test('chips outside the lists become null', () => {
  const ok = sanitizeListenRow(base(), 'detected_at').input
  assert.equal(ok.habitat_type, 'forest')
  assert.equal(ok.canopy_cover, 'partial')
  assert.equal(ok.disturbance_level, 'low')
  assert.equal(ok.water_present, true)
  const bad = sanitizeListenRow(base({ habitat_type: 'my spam', canopy_cover: 'my spam', disturbance_level: 'my spam', water_present: 'yes' }), 'detected_at').input
  assert.equal(bad.habitat_type, null)
  assert.equal(bad.canopy_cover, null)
  assert.equal(bad.disturbance_level, null)
  assert.equal(bad.water_present, null)
})

test('non-numbers become null', () => {
  const r = sanitizeListenRow(base({ lat: '40.1', lon: null, tz_offset: Infinity }), 'detected_at').input
  assert.equal(r.lat, null)
  assert.equal(r.lon, null)
  assert.equal(r.tz_offset, null)
  assert.equal(sanitizeListenRow(base({ lat: 40.123 }), 'detected_at').input.lat, 40.123)
})

test('a non-ISO time refuses the save path', () => {
  assert.equal(sanitizeListenRow(base({ detected_at: 'yesterday' }), 'detected_at').ok, false)
  assert.equal(sanitizeListenRow(base({ detected_at: 12345 }), 'detected_at').ok, false)
  assert.equal(sanitizeListenRow(base({ detected_at: '2026-13-45T99:00:00Z' }), 'detected_at').ok, false)
  assert.equal(sanitizeListenRow(base({ detected_at: '2026-11-04T15:00:00+00:00' }), 'detected_at').ok, true)
  assert.equal(sanitizeListenRow(base({ detected_at: '2026-11-04T15:00:00.123456+00:00' }), 'detected_at').ok, true)
})

test('started_at is used for sessions', () => {
  const r = sanitizeListenRow(base({ detected_at: undefined, started_at: '2026-11-04T15:00:00Z' }), 'started_at')
  assert.equal(r.input.detected_at, '2026-11-04T15:00:00Z')
})

test('input has exactly the nine keys', () => {
  const r = sanitizeListenRow(base({ observer_notes: 'x', insight: 'y' }), 'detected_at')
  assert.deepEqual(Object.keys(r.input).sort(), [
    'canopy_cover', 'detected_at', 'disturbance_level', 'habitat_type', 'lat', 'lon', 'species', 'tz_offset', 'water_present',
  ])
})

test('a non-numeric or non-finite confidence drops the entry', () => {
  const r = sanitizeListenRow(base({
    species: [
      { common_name: 'American Robin', confidence: '0.9' },
      { common_name: 'American Robin', confidence: NaN },
      { common_name: 'American Robin', confidence: Infinity },
      { common_name: 'American Robin' },
      { common_name: 'American Robin', confidence: 0.8 },
    ],
  }), 'detected_at')
  assert.deepEqual(r.input.species.map(s => s.confidence), [0.8])
})

test('non-array species become an empty array', () => {
  for (const species of [null, undefined, 'American Robin', { common_name: 'American Robin', confidence: 0.9 }, 7]) {
    const r = sanitizeListenRow(base({ species }), 'detected_at')
    assert.equal(r.ok, true)
    assert.deepEqual(r.input.species, [])
  }
})

test('an impossible calendar date or time refuses the save path', () => {
  for (const t of ['2026-02-30T15:00:00Z', '2026-04-31T15:00:00Z', '2026-02-29T15:00:00Z', '2026-11-04T24:00:00Z', '2026-11-04T15:60:00Z', '2026-11-04T15:00:60Z', '2026-11-04T15:00:00+24:00']) {
    assert.equal(sanitizeListenRow(base({ detected_at: t }), 'detected_at').ok, false, t)
  }
  assert.equal(sanitizeListenRow(base({ detected_at: '2028-02-29T15:00:00Z' }), 'detected_at').ok, true, 'leap day')
  assert.equal(sanitizeListenRow(base({ detected_at: '2026-11-04T23:59:59-07:00' }), 'detected_at').ok, true)
})
