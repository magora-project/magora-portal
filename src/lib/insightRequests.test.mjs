// Insight request bodies: every client asks the server by kind and id; none writes an insight itself.
// Run: node src/lib/insightRequests.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mobileInsightBody, sessionInsightBody, sessionPublishUpdate, storeSessionInsight } from './insightRequests.js'

const species = [
  { common_name: 'Robin', confidence: 0.29 },
  { common_name: 'Wren', confidence: 0.30 },
  { common_name: 'Dog', confidence: 0.9 },
]

test('mobileInsightBody carries kind and id', () => {
  const m = { id: 'm1', species, lat: 1, lon: 2, detected_at: 't', tz_offset: 60 }
  const body = mobileInsightBody(m)
  assert.equal(body.kind, 'mobile_detection')
  assert.equal(body.id, 'm1')
  assert.equal(body.detected_at, 't')
  assert.deepEqual(body.species.map(s => s.common_name), ['Wren'])
  assert.equal('mobile' in body, false)
  assert.equal('detection_id' in body, false)
})

test('sessionInsightBody carries kind and id', () => {
  const s = { id: 's1', species, lat: 1, lon: 2, started_at: 'start' }
  const body = sessionInsightBody(s)
  assert.equal(body.kind, 'listen_session')
  assert.equal(body.id, 's1')
  assert.equal(body.detected_at, 'start')
  assert.equal('mobile' in body, false)
  assert.equal('detection_id' in body, false)
})

test('no client calls a set_*_insight RPC', () => {
  const root = path.dirname(fileURLToPath(import.meta.url)) + '/..'
  const offenders = []
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.jsx?$/.test(e.name) && /rpc\(\s*['"]set_[a-z_]*insight['"]/.test(fs.readFileSync(p, 'utf8'))) offenders[offenders.length] = p
    }
  }
  walk(root)
  assert.deepEqual(offenders, [], `clients still write insights: ${offenders.join(', ')}`)
})

// ── Publishing: the client never writes an insight; it asks the server to store one ──
test('the publish payload has no insight key', () => {
  const u = sessionPublishUpdate({ center: { lat: 1, lon: 2 }, metadata: { habitat: 'Forest' }, nowIso: 'T' })
  assert.equal('insight' in u, false)
  assert.equal(u.published, true)
  assert.equal(u.habitat_type, 'forest')
  assert.equal(u.ended_at, 'T')
  assert.equal(u.lat, 1)
})

test('storeSessionInsight posts kind and id', async () => {
  const calls = []
  const fakeFetch = async (url, opts) => { calls.push([url, opts]); return { ok: true, status: 200 } }
  assert.equal(await storeSessionInsight('s1', fakeFetch), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/api/insight')
  assert.equal(calls[0][1].method, 'POST')
  assert.equal(calls[0][1].body, '{"kind":"listen_session","id":"s1"}')
})

test('storeSessionInsight never throws', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.equal(await storeSessionInsight('s1', async () => { throw new Error('net') }), false)
    assert.equal(await storeSessionInsight('s1', async () => ({ ok: false, status: 500 })), false)
  } finally {
    console.warn = warn
  }
})

test('the modal stores the insight after publishing', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, '../components/ListenModal.jsx'), 'utf8')
  const start = src.indexOf('async function publishListen')
  assert.ok(start >= 0)
  const open = src.indexOf('{', start)
  let depth = 0, end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) { end = i; break }
  }
  const body = src.slice(open, end + 1)
  const pub = body.indexOf('publishSession(')
  assert.ok(pub >= 0)
  const pubEnd = body.indexOf('})', pub)
  assert.ok(!body.slice(pub, pubEnd).includes('insight'))
  const store = body.indexOf('storeSessionInsight(sessionIdRef.current)')
  assert.ok(store > pubEnd)
  assert.ok(!body.slice(0, store).endsWith('await '))
})
