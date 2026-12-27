// Bounds on the public pulse and narrative endpoints (spec 2026-12-26 §3.1): the caller chooses
// no window, node_id is a UUID, and only an active node has pulses generated for it.
// Run: node api/pulse-ondemand.test.mjs
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import pulseHandler from './pulse-ondemand.js'
import narrativeHandler from './narrative-ondemand.js'
import { pulseBatch } from './_pulse/core.js'

const SB = 'https://sb.test/rest/v1/'
const ID = '3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b'
const NOW = '2026-12-26T12:00:00Z'
const TODAY = { start: '2026-12-26T00:00:00.000Z', end: '2026-12-27T00:00:00.000Z', cadence: 'on_demand' }

const ENV = {
  VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service', ANTHROPIC_API_KEY: 'anthropic',
}

const NODE = {
  id: ID, name: 'Willow Creek', location: { type: 'Point', coordinates: [-105.2, 40.1] },
  elevation_m: 1600, elevation_unit: 'm', is_active: true,
}
const DETECTION = { species_name: 'American Robin', confidence: 0.9, detected_at: '2026-12-26T08:00:00Z' }

// One species in the window, never detected before it (the HEAD counts below are all 0).
const routesFor = nodeRows => [
  ['nodes?', nodeRows],
  [`detections?node_id=eq.${ID}&detected_at=gte.`, [DETECTION]],
]

// routes: [prefix, rows] pairs for Supabase table reads; anything unrouted reads as []. rpc/upsert_pulse
// echoes its arguments back as the stored row. opts.status: (path) => status of a table read (default
// 200). opts.onRead: (path) runs before a table read is answered. fn receives every request made, as
// { url, path, method, body }. Date is mocked at NOW. A URL outside the named hosts fails the test.
function withFetch(routes, fn, opts = {}) {
  const real = globalThis.fetch
  const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
  Object.assign(process.env, ENV)
  mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) })
  const calls = []
  const unexpected = []
  const reply = (status, body, count = 0) => ({
    ok: status < 300, status,
    json: async () => body,
    text: async () => (body == null ? '' : JSON.stringify(body)),
    headers: { get: name => (name === 'content-range' ? `*/${count}` : null) },
  })
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    const call = { url: u, path: null, method: init.method || 'GET', body }
    calls.push(call)
    if (u.startsWith(SB)) {
      const path = u.slice(SB.length)
      call.path = path
      if (path === 'rpc/upsert_pulse') {
        const row = Object.fromEntries(Object.entries(body).map(([k, v]) => [k.slice(2), v]))
        return reply(200, { ...row, id: `pulse-${calls.length}`, generated_at: new Date().toISOString(), posted_to_feed: false })
      }
      if (path.startsWith('rpc/')) return reply(200, null)
      opts.onRead?.(path)
      const hit = routes.find(([prefix]) => path.startsWith(prefix))
      return reply(opts.status?.(path) ?? 200, hit ? hit[1] : [])
    }
    if (u.startsWith('https://api.anthropic.com/')) return reply(200, { content: [{ text: 'A robin is here. Have you heard it?' }] })
    if (u.startsWith('https://api.inaturalist.org/')) return reply(200, { total_results: 0, results: [] })
    unexpected.push(u)
    throw new Error(`unexpected fetch in test: ${u}`)
  }
  return Promise.resolve()
    .then(() => fn(calls))
    .then(() => assert.deepEqual(unexpected, [], 'no request left the stubbed hosts'))
    .finally(() => {
      mock.timers.reset()
      globalThis.fetch = real
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })
}

async function post(handler, body) {
  const res = { statusCode: null, payload: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = obj => { res.payload = obj; return res }
  await handler({ method: 'POST', body }, res)
  return res
}

const HANDLERS = [['pulse', pulseHandler], ['narrative', narrativeHandler]]
const pulseReads = calls => calls.filter(c => c.path?.startsWith('pulses?'))
const upserts = calls => calls.filter(c => c.path === 'rpc/upsert_pulse')
const rpcCalls = calls => calls.filter(c => c.path?.startsWith('rpc/'))
const outside = calls => calls.filter(c => !c.url.startsWith(SB))

function assertWindow(calls, window) {
  assert.ok(pulseReads(calls).length > 0, 'the window was read')
  for (const { path } of pulseReads(calls)) {
    const q = new URLSearchParams(path.slice(path.indexOf('?') + 1))
    assert.equal(q.get('window_start'), `eq.${window.start}`)
    assert.equal(q.get('window_end'), `eq.${window.end}`)
    assert.equal(q.get('cadence'), `eq.${window.cadence}`)
  }
  assert.ok(upserts(calls).length > 0, 'at least one pulse was stored')
  for (const { body } of upserts(calls)) {
    assert.deepEqual(
      { start: body.p_window_start, end: body.p_window_end, cadence: body.p_cadence }, window)
  }
}

for (const [name, handler] of HANDLERS) {
  test(`${name}: body window is ignored`, () =>
    withFetch(routesFor([NODE]), async calls => {
      const res = await post(handler, {
        node_id: ID, window: { start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z', cadence: 'x' },
      })
      assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
      assertWindow(calls, TODAY)
    }))

  test(`${name}: one window per request`, () =>
    withFetch(routesFor([NODE]), async calls => {
      const res = await post(handler, { node_id: ID })
      assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
      assert.equal(new Date().toISOString(), '2026-12-27T00:00:01.000Z', 'the clock crossed midnight')
      assertWindow(calls, TODAY)
    }, { onRead: path => { if (path.startsWith('pulses?')) mock.timers.setTime(Date.parse('2026-12-27T00:00:01Z')) } }))

  test(`${name}: bad node_id is 400 with no fetch`, () =>
    withFetch(routesFor([NODE]), async calls => {
      for (const bad of [undefined, 'n1', [ID], `${ID}&select=*`]) {
        const res = await post(handler, { node_id: bad })
        assert.equal(res.statusCode, 400, `${JSON.stringify(bad)}: ${JSON.stringify(res.payload)}`)
        assert.equal(typeof res.payload.error, 'string')
      }
      assert.deepEqual(calls.map(c => c.url), [])
    }))
}

test('narrative refuses an unknown surface', () =>
  withFetch(routesFor([NODE]), async calls => {
    const res = await post(narrativeHandler, { node_id: ID, surface: 'nope' })
    assert.equal(res.statusCode, 400, JSON.stringify(res.payload))
    assert.equal(typeof res.payload.error, 'string')
    assert.deepEqual(calls.map(c => c.url), [])
  }))

const NOT_ACTIVE = [
  ['is_active false', [{ ...NODE, is_active: false }]],
  ['is_active null', [{ ...NODE, is_active: null }]],
  ['no row', []],
  ['a failed node read', [NODE], { status: path => (path.startsWith('nodes?') ? 500 : 200) }],
]

for (const [label, nodeRows, opts] of NOT_ACTIVE) {
  test(`a node that is not active generates nothing: ${label}`, () =>
    withFetch(routesFor(nodeRows), async calls => {
      const pulse = await post(pulseHandler, { node_id: ID })
      assert.equal(pulse.statusCode, 200, JSON.stringify(pulse.payload))
      assert.deepEqual(pulse.payload, { pulse: null, selection: { per_surface: { detection_card: null } }, selected: null })

      const narrative = await post(narrativeHandler, { node_id: ID })
      assert.equal(narrative.statusCode, 200, JSON.stringify(narrative.payload))
      assert.deepEqual(narrative.payload, { pulse: null, narrative: null, voice: 'node' })

      assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
      assert.deepEqual(outside(calls).map(c => c.url), [], 'no model or iNaturalist call')
    }, opts))
}

test('a fresh cached pulse is served for an inactive node', () => {
  const row = {
    id: 'cached', node_id: ID, kind: 'novel_detection', window_start: TODAY.start, window_end: TODAY.end,
    cadence: TODAY.cadence, generated_at: '2026-12-26T11:00:00Z', score: 0.5, components: {},
    weights_version: 'v1', subject: { species: ['American Robin'] }, evidence: {}, posted_to_feed: false,
  }
  return withFetch([['pulses?', [row]], ...routesFor([{ ...NODE, is_active: false }])], async calls => {
    const res = await post(pulseHandler, { node_id: ID })
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
    assert.equal(res.payload.pulse.pulse_id, 'cached')
    assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
  })
})

test('pulseBatch keeps its window', () =>
  withFetch(routesFor([NODE]), async calls => {
    const window = { start: '2026-12-25T00:00:00.000Z', end: '2026-12-26T00:00:00.000Z' }
    await pulseBatch(ID, window, 'daily', { suppressAlert: true })
    assert.ok(upserts(calls).length > 0, 'at least one pulse was stored')
    for (const { body } of upserts(calls)) {
      assert.equal(body.p_window_start, window.start)
      assert.equal(body.p_window_end, window.end)
      assert.equal(body.p_cadence, 'daily')
    }
  }))
