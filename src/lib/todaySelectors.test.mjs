// Today selectors (v4 Today plan, Task 6).

import test from 'node:test'
import assert from 'node:assert/strict'
import * as sel from './todaySelectors.js'

const now = new Date(2026, 11, 21, 15, 0, 0)
const at = (h, m = 0, dayOffset = 0) => new Date(2026, 11, 21 + dayOffset, h, m, 0).toISOString()
const det = (id, node_id, species_name, detected_at) => ({ id, node_id, species_name, detected_at })

test('heardToday takes the newest row per node, today only, at most three', () => {
  const nodes = { n1: { id: 'n1' }, n2: { id: 'n2' }, n3: { id: 'n3' }, n4: { id: 'n4' }, n5: { id: 'n5' } }
  const rows = [
    det('a1', 'n1', 'American Robin', at(7)),
    det('a2', 'n1', 'American Robin', at(9)),
    det('b1', 'n2', "Steller's Jay", at(10)),
    det('c1', 'n3', 'Song Sparrow', at(8)),
    det('d1', 'n4', 'Spotted Towhee', at(6)),
    det('e1', 'n5', 'Barn Owl', at(23, 0, -1)),
  ]
  const out = sel.heardToday(rows, nodes, now)
  assert.equal(out.length, 3)
  assert.deepEqual(out.map(x => x.d.id), ['b1', 'a2', 'c1'])
  assert.equal(out[0].node, nodes.n2)
  assert.equal(out[1].node, nodes.n1)
  assert.equal(out[2].node, nodes.n3)
  assert.ok(!out.some(x => x.d.node_id === 'n5'))
})

test('a hidden newest row falls back to the newest visible row', () => {
  const nodes = { A: { id: 'A' } }
  const rows = [
    det('r', 'A', 'American Robin', at(8)),
    det('h', 'A', 'Human vocal', at(9)),
  ]
  const out = sel.heardToday(rows, nodes, now)
  assert.equal(out.length, 1)
  assert.equal(out[0].d.id, 'r')
})

test('a node with only hidden rows is skipped', () => {
  const nodes = { A: { id: 'A' }, B: { id: 'B' } }
  const rows = [
    det('h1', 'A', 'Human vocal', at(9)),
    det('h2', 'A', 'Gunshot', at(10)),
    det('r', 'B', 'American Robin', at(8)),
  ]
  const out = sel.heardToday(rows, nodes, now)
  assert.deepEqual(out.map(x => x.d.id), ['r'])
})

test('voiceLine uses the first sentence of a stored insight', () => {
  assert.deepEqual(
    sel.voiceLine({ insight: 'The jay is back. It came early.' }, '6:12 am'),
    { text: 'The jay is back.', voice: true },
  )
})

test('voiceLine without an insight is plain', () => {
  assert.deepEqual(
    sel.voiceLine({ species_name: 'American Robin' }, '6:12 am'),
    { text: 'American Robin · 6:12 am', voice: false },
  )
})

test('speciesTodayGloss', () => {
  assert.equal(sel.speciesTodayGloss({ unique: 19 }), '19 species heard across the network today')
  assert.equal(sel.speciesTodayGloss({ unique: 1 }), '1 species heard across the network today')
  assert.equal(sel.speciesTodayGloss(null), null)
})

test('todayView', () => {
  assert.deepEqual(sel.todayView([]), { strip: null, cards: [], quiet: true })
  const a = { d: 1 }
  const b = { d: 2 }
  assert.deepEqual(sel.todayView([a, b]), { strip: a, cards: [a, b], quiet: false })
})

test('shouldGenerate', () => {
  assert.equal(sel.shouldGenerate('T', undefined), false)
  assert.equal(sel.shouldGenerate('T', { error: true }), false)
  assert.equal(sel.shouldGenerate(null, { loading: true }), false)
  assert.equal(sel.shouldGenerate(null, { text: 'T' }), false)
  assert.equal(sel.shouldGenerate(null, undefined), true)
  assert.equal(sel.shouldGenerate(null, { error: true }), true)
})

test('onInsightClick calls request only when shouldGenerate', () => {
  let calls = 0
  const request = () => { calls += 1 }
  sel.onInsightClick('T', undefined, request)
  assert.equal(calls, 0)
  sel.onInsightClick(null, undefined, request)
  assert.equal(calls, 1)
})
