// Regional species (spec 2026-12-26 §3.4): coordinates are checked and rounded before eBird is asked,
// and only a found list may be cached.
// Run: node api/regional-species.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import handler from './regional-species.js'

const KEY = 'ebird-secret'
const EBIRD = 'https://api.ebird.org/v2/data/obs/geo/recent?'
const upstream = (lat, lon) => `${EBIRD}lat=${lat}&lng=${lon}&dist=50&maxResults=10000&back=30`
const CACHED = 'public, s-maxage=86400'
const OBS = [
  { speciesCode: 'amerob', comName: 'American Robin' },
  { speciesCode: 'amerob', comName: 'American Robin' },
  { speciesCode: 'nocomname' },
  { comName: 'No Code' },
  { speciesCode: 'bkcchi', comName: 'Black-capped Chickadee' },
]

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body })
const found = () => reply(200, OBS)

// ebird() answers the eBird request. A URL outside eBird's recent-observations path fails the test.
async function withFetch(ebird, fn, key = KEY) {
  const real = globalThis.fetch
  const saved = process.env.EBIRD_API_KEY
  if (key === null) delete process.env.EBIRD_API_KEY
  else process.env.EBIRD_API_KEY = key
  const calls = []
  const unexpected = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, headers: init.headers })
    if (u.startsWith(EBIRD)) return ebird()
    unexpected.push(u)
    throw new Error(`unexpected fetch in test: ${u}`)
  }
  try {
    await fn(calls)
    assert.deepEqual(unexpected, [], 'no request left the named URLs')
  } finally {
    globalThis.fetch = real
    if (saved === undefined) delete process.env.EBIRD_API_KEY
    else process.env.EBIRD_API_KEY = saved
  }
}

async function get(query, method = 'GET') {
  const res = { statusCode: null, payload: null, headers: {} }
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value }
  res.status = code => { res.statusCode = code; return res }
  res.json = obj => { res.payload = obj; return res }
  await handler({ method, query }, res)
  return res
}

function assertUncached(res, status) {
  assert.equal(res.statusCode, status, JSON.stringify(res.payload))
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.doesNotMatch(JSON.stringify(res.payload), new RegExp(KEY))
}

test('0,0 is accepted', () =>
  withFetch(found, async calls => {
    const res = await get({ lat: '0', lon: '0' })
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
    assert.deepEqual(calls, [{ url: upstream(0, 0), headers: { 'X-eBirdApiToken': KEY } }])
  }))

test('coordinates are rounded upstream', async () => {
  for (const [lat, lon, sentLat, sentLon] of [
    ['40.12678', '-105.27456', '40.13', '-105.27'],
    ['+40.1', '105', '40.1', '105'],
    ['90', '180', '90', '180'],
    ['-90', '-180', '-90', '-180'],
    ['89.999', '-179.999', '90', '-180'],
    ['-0.001', '-0', '0', '0'],
    ['0.0000001', '0.005', '0', '0.01'],
  ]) {
    await withFetch(found, async calls => {
      await get({ lat, lon })
      assert.deepEqual(calls.map(c => c.url), [upstream(sentLat, sentLon)], `${lat},${lon}`)
    })
  }
})

test('bad coordinates are 400 with no fetch', async () => {
  for (const query of [
    { lat: '91', lon: '0' },
    { lat: '90.004', lon: '0' },
    { lat: '-91', lon: '0' },
    { lat: '0', lon: '181' },
    { lat: '0', lon: '-180.004' },
    { lat: 'x', lon: '0' },
    { lat: '1e2', lon: '0' },
    { lat: '0', lon: '1e2' },
    { lat: '0x10', lon: '0' },
    { lat: '40abc', lon: '0' },
    { lat: '', lon: '0' },
    { lat: '0', lon: '' },
    { lat: '1&key=x', lon: '0' },
    { lat: ['1', '2'], lon: '0' },
    { lat: '0', lon: ['1'] },
    { lat: '0' },
    { lon: '0' },
  ]) {
    await withFetch(found, async calls => {
      const res = await get(query)
      assertUncached(res, 400)
      assert.equal(typeof res.payload.error, 'string')
      assert.deepEqual(calls, [], JSON.stringify(query))
    })
  }
})

test('a found list is cached for a day', () =>
  withFetch(found, async () => {
    const res = await get({ lat: '40', lon: '-105' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], CACHED)
    assert.deepEqual(res.payload, { species: ['American Robin', 'Black-capped Chickadee'], count: 2 })
  }))

test('an empty list is not cached', async () => {
  for (const body of [[], {}, null, [{ speciesCode: 'nocomname' }]]) {
    await withFetch(() => reply(200, body), async () => {
      const res = await get({ lat: '40', lon: '-105' })
      assertUncached(res, 200)
      assert.deepEqual(res.payload, { species: [], count: 0 }, JSON.stringify(body))
    })
  }
})

test('a wrong method is not cached', () =>
  withFetch(found, async calls => {
    assertUncached(await get({ lat: '40', lon: '-105' }, 'POST'), 405)
    assert.deepEqual(calls, [])
  }))

test('a missing key is not cached', () =>
  withFetch(found, async calls => {
    assertUncached(await get({ lat: '40', lon: '-105' }), 500)
    assert.deepEqual(calls, [])
  }, null))

test('an eBird failure is 502 and not cached', () =>
  withFetch(() => reply(500, {}), async () => {
    const res = await get({ lat: '40', lon: '-105' })
    assertUncached(res, 502)
    assert.deepEqual(res.payload, { error: 'eBird error: 500' })
  }))

// Node's fetch quotes a header value it refuses, so the thrown message can hold the key.
test('a failed request is 500, not cached, and neither answers nor logs the key', async t => {
  const failures = {
    'a rejected fetch': () => { throw new TypeError(`Headers.append: "${KEY}" is an invalid header value.`) },
    'an unreadable body': () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError(KEY) } }),
  }
  const log = t.mock.method(console, 'error', () => {})
  for (const [name, ebird] of Object.entries(failures)) {
    await withFetch(ebird, async () => {
      const res = await get({ lat: '40', lon: '-105' })
      assertUncached(res, 500)
      assert.deepEqual(res.payload, { error: 'Could not load regional species' }, name)
    })
  }
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [
    ['regional species lookup failed:', 'TypeError'],
    ['regional species lookup failed:', 'SyntaxError'],
  ])
})

test('RegisterNode rounds the lookup and not the registration', () => {
  const page = fs.readFileSync(fileURLToPath(new URL('../src/pages/RegisterNode.jsx', import.meta.url)), 'utf8')
  assert.ok(page.includes('fetch(`/api/regional-species?lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}`)'))
  const registration = page.split("fetch('/api/register-node'")[1].split('const data = await res.json()')[0]
  assert.match(registration, /^ +lat: parseFloat\(form\.lat\),$/m)
  assert.match(registration, /^ +lon: parseFloat\(form\.lon\),$/m)
  assert.equal(page.match(/toFixed|Math\.round/g).length, 2, 'nothing else is rounded')
})
