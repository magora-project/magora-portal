// Bounds on the public report endpoint (spec 2026-12-26 §3.2): a report saved before its period ended
// is rebuilt, a build that crosses the end is not saved, and bad input is refused before any request.
// Run: node api/report-ondemand.test.mjs
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import handler from './report-ondemand.js'
// Namespace imports, so that a missing export fails its own case and not the whole file.
import * as generate from './_report/generate.js'
import * as payload from './_report/payload.js'

const SB = 'https://sb.test/rest/v1/'
const ID = '3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b'
const NOW = '2026-12-26T12:00:00.000Z'
const HOUR = 3600000
const MINUTE = 60000

const ENV = {
  VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service', ANTHROPIC_API_KEY: 'anthropic',
}

const NODE = {
  id: ID, name: 'Willow Creek', location: { type: 'Point', coordinates: [-105.2, 40.1] },
  elevation_m: 1600, elevation_unit: 'm', is_active: true,
}
const SOUTH = { ...NODE, location: { type: 'Point', coordinates: [149.1, -40] } }
const DETECTION = { species_name: 'American Robin', confidence: 0.9, detected_at: '2026-12-26T08:00:00Z' }
const TEXT = 'A robin was here. I wonder where it goes.'

const at = (iso, offsetMs = 0) => new Date(Date.parse(iso) + offsetMs).toISOString()
// A stored node_reports row, narrated a second after it was generated.
const row = (generatedAt, extra = {}) => ({
  payload: { stored: true }, narrative: 'Stored.', voice: 'node', model: 'stored-model',
  generated_at: generatedAt, narrated_at: at(generatedAt, 1000), ...extra,
})

// opts: now; nodes (rows of `nodes?`); report (the stored row, or none); status(path) => status of a
// table read (default 200); onRead(path) runs before a table read is answered; onModel() runs before
// Anthropic answers; modelStatus. fn receives every request made, as { url, path, method, body }.
// Date is mocked. A URL outside the named hosts fails the test.
function withFetch(opts, fn) {
  const real = globalThis.fetch
  const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
  Object.assign(process.env, ENV)
  mock.timers.enable({ apis: ['Date'], now: Date.parse(opts.now ?? NOW) })
  const calls = []
  const unexpected = []
  const reply = (status, body) => ({
    ok: status < 300, status,
    json: async () => body,
    text: async () => (body == null ? '' : JSON.stringify(body)),
    headers: { get: name => (name === 'content-range' ? '*/0' : null) },
  })
  const routes = [
    ['nodes?', opts.nodes ?? [NODE]],
    ['node_reports?', opts.report ? [opts.report] : []],
    [`detections?node_id=eq.${ID}&detected_at=gte.`, [DETECTION]],
  ]
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    const call = { url: u, path: null, method: init.method || 'GET', body }
    calls.push(call)
    if (u.startsWith(SB)) {
      const path = u.slice(SB.length)
      call.path = path
      if (path === 'rpc/set_node_report') return reply(opts.saveStatus ?? 200, null)
      opts.onRead?.(path)
      const hit = routes.find(([prefix]) => path.startsWith(prefix))
      return reply(opts.status?.(path) ?? 200, hit ? hit[1] : [])
    }
    if (u === 'https://api.anthropic.com/v1/messages') {
      opts.onModel?.()
      return reply(opts.modelStatus ?? 200, { content: [{ type: 'text', text: TEXT }] })
    }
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

async function post(body) {
  const res = { statusCode: null, payload: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = obj => { res.payload = obj; return res }
  await handler({ method: 'POST', body }, res)
  return res
}

const modelCalls = calls => calls.filter(c => c.url.startsWith('https://api.anthropic.com/'))
const rpcCalls = calls => calls.filter(c => c.path?.startsWith('rpc/'))

function assertServed(res, calls) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
  assert.equal(res.payload.report?.narrative, 'Stored.')
  assert.equal(res.payload.report.cached, true)
  assert.equal(modelCalls(calls).length, 0, 'no model call')
  assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
}

function assertBuilt(res, calls) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
  assert.equal(res.payload.report?.narrative, TEXT)
  assert.equal(res.payload.report.cached, false)
  assert.equal(modelCalls(calls).length, 1, 'one model call')
}

function assertRebuilt(res, calls) {
  assertBuilt(res, calls)
  assert.deepEqual(rpcCalls(calls).map(c => c.path), ['rpc/set_node_report'])
}

function assertNothing(res, calls) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
  assert.deepEqual(res.payload, { report: null })
  assert.equal(modelCalls(calls).length, 0, 'no model call')
  assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
}

// ── The rules on their own ──────────────────────────────────────────────────
const END = '2026-12-27T00:00:00.000Z'
const end = Date.parse(END)

test('isReportCurrent: a partial row is current for 6 hours, until the period ends', () => {
  const now = Date.parse(NOW)
  const current = hoursMs => generate.isReportCurrent(row(at(NOW, -hoursMs)), END, now)
  assert.equal(generate.REPORT_PARTIAL_TTL_MS, 6 * HOUR)
  assert.equal(current(6 * HOUR - MINUTE), true)
  assert.equal(current(6 * HOUR), true)
  assert.equal(current(6 * HOUR + 1), false)

  const late = row('2026-12-26T23:59:59.000Z')
  assert.equal(generate.isReportCurrent(late, END, end - 1), true)
  assert.equal(generate.isReportCurrent(late, END, end), false)
  assert.equal(generate.isReportCurrent(late, END, end + MINUTE), false)
})

test('isReportCurrent: a row generated at or after the end is final', () => {
  const later = end + 10 * 24 * HOUR
  assert.equal(generate.isReportCurrent(row(END), END, later), true)
  assert.equal(generate.isReportCurrent(row(at(END, HOUR)), END, later), true)
  assert.equal(generate.isReportCurrent(row(at(END, -1)), END, later), false)
})

test('isReportCurrent: a row needs a narrative at least as new as its payload', () => {
  const now = Date.parse(NOW)
  const made = at(NOW, -HOUR)
  const current = extra => generate.isReportCurrent(row(made, extra), END, now)
  assert.equal(current({ narrated_at: made }), true)
  assert.equal(current({ narrative: null }), false)
  assert.equal(current({ narrated_at: null }), false)
  assert.equal(current({ narrated_at: at(made, -1) }), false)
  assert.equal(generate.isReportCurrent(null, END, now), false)
})

test('maySaveReport: more than 5 minutes before the end, or started after it', () => {
  const margin = 5 * MINUTE
  assert.equal(generate.REPORT_SAVE_MARGIN_MS, margin)
  const save = generate.maySaveReport
  assert.equal(save(end - HOUR, END, end - margin - 1), true)
  assert.equal(save(end - HOUR, END, end - margin), false)
  assert.equal(save(end - 1, END, end + MINUTE), false)
  assert.equal(save(end, END, end + MINUTE), true)
  assert.equal(save(end + HOUR, END, end + 2 * HOUR), true)
})

test('resolveReportWindow gives each cadence its end', () => {
  const window = (...args) => payload.resolveReportWindow(...args)
  assert.equal(window('daily', '2026-12-26').end, END)
  assert.equal(window('seasonal', '2027-winter', 40).end, '2027-03-01T00:00:00.000Z')
  assert.equal(window('seasonal', '2027-winter', -40).end, '2027-09-01T00:00:00.000Z')
  assert.equal(window('annual', '2026').end, '2027-01-01T00:00:00.000Z')
  assert.throws(() => window('decade', '2026'), /unsupported cadence/)
})

// ── Through the handler ─────────────────────────────────────────────────────
// Each period contains NOW.
const PERIODS = [
  ['daily', '2026-12-26', END],
  ['seasonal', '2027-winter', '2027-03-01T00:00:00.000Z'],
  ['annual', '2026', '2027-01-01T00:00:00.000Z'],
]

for (const [cadence, date, periodEnd] of PERIODS) {
  const body = { node_id: ID, cadence, date }

  test(`${cadence}: a partial row under 6 hours is served`, () =>
    withFetch({ report: row(at(NOW, -5 * HOUR)) }, async calls => {
      assertServed(await post(body), calls)
    }))

  test(`${cadence}: a partial row over 6 hours is rebuilt`, () =>
    withFetch({ report: row(at(NOW, -7 * HOUR)) }, async calls => {
      assertRebuilt(await post(body), calls)
    }))

  test(`${cadence}: a partial row is rebuilt after the period ends`, () =>
    withFetch({ now: at(periodEnd, HOUR), report: row(at(periodEnd, -30 * MINUTE)) }, async calls => {
      assertRebuilt(await post(body), calls)
    }))

  test(`${cadence}: a row generated at the end is served`, () =>
    withFetch({ now: at(periodEnd, 240 * HOUR), report: row(periodEnd) }, async calls => {
      assertServed(await post(body), calls)
    }))
}

const DAILY = { node_id: ID, cadence: 'daily', date: '2026-12-26' }
const PARTIAL = row('2026-12-26T23:30:00.000Z')
const AFTER = '2026-12-27T01:00:00.000Z'

test('an inactive node\'s partial row is still served', () =>
  withFetch({ now: AFTER, report: PARTIAL, nodes: [{ ...NODE, is_active: false }] }, async calls => {
    assertServed(await post(DAILY), calls)
  }))

const nodesFail = path => (path.startsWith('nodes?') ? 500 : 200)

const CANNOT_AUTHOR = [
  ['an inactive node', { nodes: [{ ...NODE, is_active: false }] }],
  ['a node with no active flag', { nodes: [{ ...NODE, is_active: null }] }],
  ['an unknown node', { nodes: [] }],
  ['a failed node read', { status: nodesFail }],
]
const UNUSABLE = [
  ['no row', undefined],
  ['a row with no narrative', { ...PARTIAL, narrative: null }],
  ['a row whose narrative is older than its payload', { ...PARTIAL, narrated_at: at(PARTIAL.generated_at, -1) }],
]

for (const [who, opts] of CANNOT_AUTHOR) {
  for (const [what, report] of UNUSABLE) {
    test(`${who} with ${what} authors nothing`, () =>
      withFetch({ ...opts, now: AFTER, report }, async calls => {
        assertNothing(await post(DAILY), calls)
      }))
  }
}

// The seasonal path reads the node before the cache, for its latitude. That read failing must not
// count as an active node.
const SEASON = { node_id: ID, cadence: 'seasonal', date: '2027-winter' }

test('seasonal: a failed node read authors nothing', () =>
  withFetch({ status: nodesFail }, async calls => {
    assertNothing(await post(SEASON), calls)
  }))

test('seasonal: a failed node read serves the stored row', () =>
  withFetch({ status: nodesFail, report: row(at(NOW, -7 * HOUR)) }, async calls => {
    assertServed(await post(SEASON), calls)
  }))

test('a build that crosses the end is returned but not saved', () =>
  withFetch({
    now: '2026-12-26T23:50:00.000Z',
    onModel: () => mock.timers.setTime(Date.parse('2026-12-27T00:01:00Z')),
  }, async calls => {
    assertBuilt(await post(DAILY), calls)
    assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
  }))

// The start time is taken before the first data read, not after the payload is built.
test('a build whose reads cross the end is not saved', () =>
  withFetch({
    now: '2026-12-26T23:50:00.000Z',
    onRead: path => { if (path.startsWith('detections?')) mock.timers.setTime(Date.parse('2026-12-27T00:01:00Z')) },
  }, async calls => {
    assertBuilt(await post(DAILY), calls)
    assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
  }))

test('a build with 5 minutes or less left is returned but not saved', () =>
  withFetch({ now: '2026-12-26T23:55:00.000Z' }, async calls => {
    assertBuilt(await post(DAILY), calls)
    assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
  }))

test('a build with more than 5 minutes left is saved', () =>
  withFetch({ now: '2026-12-26T23:54:59.999Z' }, async calls => {
    assertRebuilt(await post(DAILY), calls)
  }))

test('a build started exactly at the end is saved', () =>
  withFetch({ now: END }, async calls => {
    assertRebuilt(await post(DAILY), calls)
  }))

test('a request that crosses midnight stays on the day it started', () =>
  withFetch({
    now: '2026-12-26T23:59:59.900Z',
    onRead: path => { if (path.startsWith('node_reports?')) mock.timers.setTime(Date.parse('2026-12-27T00:00:01Z')) },
  }, async calls => {
    assertRebuilt(await post({ node_id: ID }), calls)
    const [{ body }] = rpcCalls(calls)
    assert.equal(body.p_period_key, '2026-12-26')
    assert.equal(body.p_payload.window.start, '2026-12-26T00:00:00.000Z')
    assert.equal(body.p_payload.window.end, END)
  }))

test('one window per report', () => {
  let nodeReads = 0
  return withFetch({
    now: '2027-07-01T00:00:00.000Z',
    nodes: [SOUTH],
    status: path => (path.startsWith('nodes?') && ++nodeReads > 1 ? 500 : 200),
  }, async calls => {
    assertRebuilt(await post(SEASON), calls)
    const [{ body }] = rpcCalls(calls)
    assert.equal(body.p_period_key, '2027-winter')
    assert.equal(body.p_payload.window.start, '2027-06-01T00:00:00.000Z')
    assert.equal(body.p_payload.window.end, '2027-09-01T00:00:00.000Z')
  })
})

test('a failed rebuild leaves the row alone', () =>
  withFetch({ report: row(at(NOW, -7 * HOUR)), modelStatus: 500 }, async calls => {
    const res = await post(DAILY)
    assert.equal(res.statusCode, 502, JSON.stringify(res.payload))
    assert.equal(modelCalls(calls).length, 1)
    assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
  }))

// A read that fails must not pass for "nothing was detected" or "never heard here before": the row it
// would write is final once the period has ended.
const DETECTION_READS = [
  ['the period\'s detections', 'daily', q => q.get('select') === 'species_name,confidence,detected_at'],
  ['whether a species was heard before', 'daily', q => q.has('species_name')],
  ['the species heard before the year', 'annual', q => q.get('select') === 'species_name'],
]
for (const [what, cadence, isRead] of DETECTION_READS) {
  test(`a failed read of ${what} saves nothing and keeps the stored row`, () => {
    let failed = 0
    const report = row(at(NOW, -7 * HOUR))
    const status = path => {
      if (!path.startsWith('detections?') || !isRead(new URLSearchParams(path.slice(path.indexOf('?'))))) return 200
      failed += 1
      return 503
    }
    return withFetch({ report, status }, async calls => {
      const res = await post({ node_id: ID, cadence })
      assert.ok(failed > 0, 'the read was made')
      assert.equal(res.statusCode, 500, JSON.stringify(res.payload))
      assert.deepEqual(res.payload, { error: 'read failed: detections' })
      assert.equal(modelCalls(calls).length, 0, 'no model call')
      assert.deepEqual(rpcCalls(calls).map(c => c.path), [])
    })
  })
}

test('a report says whether it is stored, so the page can offer its link', async () => {
  const saved = async opts => {
    let out
    await withFetch(opts, async () => { out = (await post(DAILY)).payload.report.saved })
    return out
  }
  assert.equal(await saved({}), true, 'built and saved')
  assert.equal(await saved({ report: row(NOW) }), true, 'served from the store')
  assert.equal(await saved({ now: '2026-12-26T23:56:00.000Z' }), false, 'too close to the end to save')
  assert.equal(await saved({ saveStatus: 500 }), false, 'the save failed')
})

const BAD_DATES = [
  '0099-01-01',
  '2026-02-30', '+002026-12-26', '2026-1-5', 20261226, ['2026-12-26'], null, { toString: 1 },
]
const BAD_INPUT = [
  ['a node_id that is not a UUID', [{ node_id: 'n1' }, { node_id: undefined }, { node_id: [ID] }, { node_id: `${ID}&select=*` }]],
  ['a bad date', BAD_DATES.map(date => ({ ...DAILY, date }))],
  ['a season key or year for daily', [{ ...DAILY, date: '2026-winter' }, { ...DAILY, date: '2026' }]],
]

for (const [label, bodies] of BAD_INPUT) {
  test(`bad input is 400 with no fetch: ${label}`, () =>
    withFetch({}, async calls => {
      for (const body of bodies) {
        const res = await post(body)
        assert.equal(res.statusCode, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.payload)}`)
        assert.equal(typeof res.payload.error, 'string')
      }
      assert.deepEqual(calls.map(c => c.url), [])
    }))
}

// Values that are not strings. { toString: 1 } throws if anything turns it into text.
const NOT_STRINGS = [['an object', { toString: 1 }], ['a number', 7], ['an array', ['node']]]

for (const [field, bad] of [['cadence', 'decade'], ['voice', 'elder']]) {
  test(`${field} '${bad}' is 400 with no fetch`, () =>
    withFetch({}, async calls => {
      const res = await post({ node_id: ID, [field]: bad })
      assert.equal(res.statusCode, 400, JSON.stringify(res.payload))
      assert.match(res.payload.error, new RegExp(bad))
      assert.deepEqual(calls.map(c => c.url), [])
    }))
}

for (const field of ['cadence', 'voice']) {
  for (const [label, bad] of NOT_STRINGS) {
    test(`${field} as ${label} is 400 with no fetch`, () =>
      withFetch({}, async calls => {
        const res = await post({ node_id: ID, [field]: bad })
        assert.equal(res.statusCode, 400, JSON.stringify(res.payload))
        assert.deepEqual(res.payload, { error: `${field} must be a string` })
        assert.deepEqual(calls.map(c => c.url), [])
      }))
  }
}

// Each accepted date form with the period it names. The cache is looked up by that period, the
// detections are read within it, and the row is saved under it.
const GOOD_DATES = [
  ['daily', undefined, '2026-12-26'], ['daily', '2026-12-26', '2026-12-26'],
  ['seasonal', undefined, '2027-winter'], ['seasonal', '2026-12-26', '2027-winter'],
  ['seasonal', '2027-winter', '2027-winter'],
  ['annual', undefined, '2026'], ['annual', '2026-12-26', '2026'], ['annual', '2026', '2026'],
]
const WINDOWS = {
  daily: ['2026-12-26T00:00:00.000Z', END],
  seasonal: ['2026-12-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'],
  annual: ['2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
}

for (const [cadence, date, key] of GOOD_DATES) {
  test(`${cadence}: date ${date ?? 'absent'} reads and saves ${key}`, () =>
    withFetch({}, async calls => {
      const res = await post({ node_id: ID, cadence, date })
      assertRebuilt(res, calls)
      const reads = prefix => calls.filter(c => c.path?.startsWith(prefix))
        .map(c => new URLSearchParams(c.path.slice(c.path.indexOf('?'))))

      const lookups = reads('node_reports?')
        .map(q => [q.get('node_id'), q.get('cadence'), q.get('period_key')])
      assert.deepEqual(lookups, [[`eq.${ID}`, `eq.${cadence}`, `eq.${key}`]])

      const [start, periodEnd] = WINDOWS[cadence]
      const rows = reads('detections?')
        .filter(q => q.get('select') === 'species_name,confidence,detected_at')
        .map(q => q.getAll('detected_at'))
      assert.ok(rows.length > 0, 'the detections were read')
      for (const range of rows) assert.deepEqual(range, [`gte.${start}`, `lt.${periodEnd}`])

      const [{ body }] = rpcCalls(calls)
      assert.deepEqual(body, {
        p_node_id: ID, p_cadence: cadence, p_period_key: key, p_payload: body.p_payload,
        p_narrative: TEXT, p_voice: 'node', p_model: res.payload.report.model,
      })
      assert.ok(body.p_model, 'the model is recorded')
      assert.deepEqual(body.p_payload, JSON.parse(JSON.stringify(res.payload.report.payload)))
      assert.equal(body.p_payload.window.start, start)
      assert.equal(body.p_payload.window.end, periodEnd)
    }))
}
