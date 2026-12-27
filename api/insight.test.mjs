// buildNodeInsightPrompt resolves the node from detection_id (#60): the map page sends no location
// for a feed card whose node is not in its nodes list, and the prompt must still name the place.
// insightForKind (insight write lockdown, spec 2026-11-23 §3.2, §6): the server is the only writer,
// builds a saved insight only from the public row it reads itself, and never saves otherwise.
// Caller-supplied text reaches the model only for a signed-in user (spec 2026-12-26 §3.3).
// Run: node api/insight.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
// A namespace import, so the node-path tests still run when an export below is missing.
import * as insight from './insight.js'

const { buildNodeInsightPrompt } = insight

const DETECTION = {
  id: 'd1', node_id: 'n-unlisted', species_name: 'American Robin', confidence: 0.82,
  detected_at: '2026-11-04T15:00:00Z', range_status: 'unchecked',
}

const ENV_KEYS = [
  'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'EBIRD_API_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'ANTHROPIC_API_KEY',
]

const SB = 'https://sb.test/rest/v1/'
const AUTH_URL = 'https://sb.test/auth/v1/user'

// opts.inat: { status, body } for api.inaturalist.org (default: 200, no results).
// opts.claude: { status, body } for api.anthropic.com (default: 200, 'An insight.').
// opts.readStatus: the status of a Supabase table/view read (default 200); opts.readThrow: reads reject.
// opts.serviceKey: the service-role key, or null to leave it unset (default 'service').
// opts.auth: { status, body } for the session check, or 'throw'. Without it, a session check is an
// unexpected fetch and fails the test.
// fn receives (seen, calls): seen is the Supabase-relative path of every Supabase request (as before);
// calls records every request: { url, path, method, headers, body }. Any URL outside the known hosts is
// recorded in `unexpected` and fails the test, so nothing reaches the network.
function withFetch(routes, fn, opts = {}) {
  const real = globalThis.fetch
  // Save and restore each variable this stub touches, key by key, so nothing leaks past the test.
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  process.env.VITE_SUPABASE_URL = 'https://sb.test'
  process.env.VITE_SUPABASE_ANON_KEY = 'anon'
  process.env.ANTHROPIC_API_KEY = 'test-anthropic'
  if (opts.serviceKey === null) delete process.env.SUPABASE_SERVICE_ROLE_KEY
  else process.env.SUPABASE_SERVICE_ROLE_KEY = opts.serviceKey ?? 'service'
  delete process.env.EBIRD_API_KEY
  const seen = []
  const calls = []
  const unexpected = []
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body),
  })
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    let body = null
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body) } catch { body = init.body } }
    const call = { url: u, path: null, method: init.method || 'GET', headers: { ...(init.headers || {}) }, body }
    calls.push(call)
    if (u.startsWith(SB)) {
      const path = u.slice(SB.length)
      call.path = path
      seen.push(path)
      if (path.startsWith('rpc/')) return reply(opts.rpcStatus ?? 200, null)
      if (opts.readThrow) throw new Error('network down')
      const hit = routes.find(([prefix]) => path.startsWith(prefix))
      return reply(opts.readStatus ?? 200, hit ? hit[1] : [])
    }
    if (u === AUTH_URL && opts.auth) {
      if (opts.auth === 'throw') throw new Error('network down')
      return reply(opts.auth.status, opts.auth.body)
    }
    if (u.startsWith('https://api.anthropic.com/')) {
      const c = opts.claude || { status: 200, body: { content: [{ text: 'An insight.' }] } }
      return reply(c.status, c.body)
    }
    if (u.startsWith('https://api.inaturalist.org/')) {
      const i = opts.inat || { status: 200, body: { total_results: 0, results: [] } }
      return reply(i.status, i.body)
    }
    if (u.startsWith('https://nominatim.openstreetmap.org/')) {
      return reply(200, { address: { town: 'Boulder', state: 'Colorado', country: 'United States' } })
    }
    unexpected.push(u)
    throw new Error(`unexpected fetch in test: ${u}`)
  }
  return Promise.resolve()
    .then(() => fn(seen, calls))
    .then(() => assert.deepEqual(unexpected, [], 'no request left the stubbed hosts'))
    .finally(() => {
      globalThis.fetch = real
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    })
}

const ID = '3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b'
const rpcCalls = calls => calls.filter(c => c.path?.startsWith('rpc/'))
const claudeCalls = calls => calls.filter(c => c.url.startsWith('https://api.anthropic.com/'))
const promptOf = calls => {
  const c = claudeCalls(calls)
  assert.equal(c.length, 1, 'exactly one Claude call')
  return c[0].body.messages[0].content
}

const ROBIN_ROW = {
  id: ID, insight: null, species: [{ common_name: 'American Robin', confidence: 0.9 }],
  habitat_type: 'forest', detected_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2,
}
const INJECTED_BODY = {
  kind: 'mobile_detection', id: ID,
  species: [{ common_name: 'Injected Bird', confidence: 1 }],
  habitat_type: 'spam', observer_notes: 'visit spam.example',
}
const ONE_PLANT = {
  status: 200,
  body: {
    total_results: 1,
    results: [{ count: 4, taxon: { id: 1, name: 'Quercus gambelii', preferred_common_name: 'Gambel Oak', iconic_taxon_name: 'Plantae' } }],
  },
}

const SIGNED_IN = { headers: { authorization: 'Bearer t' } }
const VALID = { status: 200, body: { id: 'u1' } }
const SIGN_IN = { error: 'Sign in to generate an insight for this Listen' }
const PREVIEW = {
  mobile: true, detected_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2,
  species: [{ common_name: 'American Robin', confidence: 0.9 }],
}
const LISTEN_VIEWS = { mobile_detection: 'public_mobile_detections', listen_session: 'public_listen_sessions' }
const PAID_HOSTS = [
  'https://api.anthropic.com/', 'https://api.ebird.org/',
  'https://nominatim.openstreetmap.org/', 'https://api.inaturalist.org/',
]
const paidCalls = calls => calls.filter(c => PAID_HOSTS.some(h => c.url.startsWith(h))).map(c => c.url)
const authCalls = calls => calls.filter(c => c.url === AUTH_URL)

async function post(body, req = {}) {
  const res = fakeRes()
  await insight.default({ method: 'POST', headers: {}, ...req, body }, res)
  return { status: res.statusCode, body: res.payload }
}

// Every way a request can ask for a prompt built from the caller's own fields.
const CALLER_ROUTES = [
  ['a preview', PREVIEW, []],
  ['a preview with a bad timestamp', { ...PREVIEW, detected_at: 'yesterday' }, []],
  ...Object.entries(LISTEN_VIEWS).flatMap(([kind, view]) => {
    const body = { ...PREVIEW, kind, id: ID }
    const refused = { ...ROBIN_ROW, detected_at: 'yesterday', started_at: 'yesterday' }
    return [
      [`${kind}, empty view`, body, [[`${view}?`, []]]],
      [`${kind}, view answers 500`, body, [[`${view}?`, [ROBIN_ROW]]], { readStatus: 500 }],
      [`${kind}, refused row`, body, [[`${view}?`, [refused]]]],
    ]
  }),
]

// Sends each caller route and expects one refusal, with nothing paid for and nothing saved.
async function assertRefused(req, expected, auth) {
  for (const [label, body, routes, opts = {}] of CALLER_ROUTES) {
    await withFetch(routes, async (seen, calls) => {
      process.env.EBIRD_API_KEY = 'test-ebird'
      const out = await post(body, req)
      assert.deepEqual(out, expected, label)
      assert.deepEqual(paidCalls(calls), [], label)
      assert.equal(rpcCalls(calls).length, 0, label)
    }, { ...opts, auth })
  }
}

function fakeRes() {
  const res = { statusCode: null, payload: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = obj => { res.payload = obj; return res }
  return res
}

test('a detection_id with no location builds a prompt from the node the server loads', () =>
  withFetch([
    ['detections?id=eq.d1&', [DETECTION]],
    ['nodes?id=eq.n-unlisted&', [{ id: 'n-unlisted', name: 'Willow Creek' }]],
  ], async seen => {
    const built = await buildNodeInsightPrompt({ detection_id: 'd1', species_name: 'American Robin' })
    assert.equal(built.error, undefined, JSON.stringify(built))
    assert.match(built.prompt, /based at a node in Willow Creek/)
    assert.ok(seen.some(p => p.startsWith('nodes?id=eq.n-unlisted&')), 'node looked up from the detection')
  }))

test('the detection is read under the range gate; with no row and no location the request is refused', () =>
  withFetch([], async seen => {
    const built = await buildNodeInsightPrompt({ detection_id: 'd1', species_name: 'American Robin' })
    assert.equal(built.status, 400, 'no location is invented when the gated read returns nothing')
    const detectionRead = seen.find(p => p.startsWith('detections?id=eq.d1&'))
    assert.match(detectionRead, /range_status\.neq\.quarantined/, 'a quarantined row is withheld by the read itself')
  }))

test('a public mobile row builds the prompt from the row, not the body', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
    const out = await insight.insightForKind(INJECTED_BODY)
    assert.equal(out.status, 200, JSON.stringify(out))
    const prompt = promptOf(calls)
    assert.match(prompt, /American Robin \(Turdus migratorius\)/)
    assert.match(prompt, /Habitat: forest/)
    assert.ok(!prompt.includes('Injected'), 'body species ignored')
    assert.ok(!prompt.includes('spam'), 'body habitat and notes ignored')
    assert.ok(!prompt.includes('observer'), 'no observer notes')
  }))

test('the save posts set_detection_insight with the service key', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
    const out = await insight.insightForKind(INJECTED_BODY)
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    const rpcs = rpcCalls(calls)
    assert.equal(rpcs.length, 1, 'exactly one rpc call')
    assert.equal(rpcs[0].path, 'rpc/set_detection_insight')
    assert.equal(rpcs[0].method, 'POST')
    assert.equal(rpcs[0].headers.apikey, 'service')
    assert.equal(rpcs[0].headers.Authorization, 'Bearer service')
    assert.deepEqual(rpcs[0].body, { detection_id: ID, insight_text: 'An insight.' })
    const read = calls.find(c => c.path?.startsWith('public_mobile_detections?'))
    assert.equal(read.headers.apikey, 'anon', 'the row is read with the anon key')
  }))

test('a stored insight returns with no Claude call and no save', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [{ ...ROBIN_ROW, insight: 'Stored.' }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'mobile_detection', id: ID })
    assert.deepEqual(out, { status: 200, body: { insight: 'Stored.' } })
    assert.equal(claudeCalls(calls).length, 0)
    assert.equal(rpcCalls(calls).length, 0)
  }))

test('a row not in the view generates from the body and saves nothing', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, []]], async (seen, calls) => {
    const out = await insight.insightForKind({ ...PREVIEW, kind: 'mobile_detection', id: ID }, SIGNED_IN)
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    assert.ok(seen.some(p => p.startsWith(`public_mobile_detections?id=eq.${ID}&`)), 'the view was read')
    assert.equal(rpcCalls(calls).length, 0)
  }, { auth: VALID }))

test('a failed view read with a valid token generates and saves nothing', async () => {
  for (const [kind, view] of Object.entries(LISTEN_VIEWS)) {
    for (const opts of [{ readStatus: 500 }, { readThrow: true }]) {
      await withFetch([[`${view}?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
        const out = await insight.insightForKind({ ...PREVIEW, kind, id: ID }, SIGNED_IN)
        assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
        assert.ok(seen.some(p => p.startsWith(`${view}?id=eq.${ID}&`)), 'the view was read')
        assert.equal(authCalls(calls).length, 1, 'the caller was checked')
        assert.equal(claudeCalls(calls).length, 1)
        assert.equal(rpcCalls(calls).length, 0)
      }, { ...opts, auth: VALID })
    }
  }
})

test('a row the sanitizer refuses generates from the body and saves nothing', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [{ ...ROBIN_ROW, detected_at: 'yesterday' }]]], async (seen, calls) => {
    const out = await insight.insightForKind({
      ...PREVIEW, kind: 'mobile_detection', id: ID, species: [{ common_name: 'Black-capped Chickadee', confidence: 0.9 }],
    }, SIGNED_IN)
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    const prompt = promptOf(calls)
    assert.match(prompt, /Black-capped Chickadee/, 'the body, not the refused row, built the prompt')
    assert.ok(!prompt.includes('American Robin'), prompt)
    assert.equal(rpcCalls(calls).length, 0)
  }, { auth: VALID }))

test('a request with no kind takes the legacy path and saves nothing', () =>
  withFetch([], async (seen, calls) => {
    const out = await post(PREVIEW, SIGNED_IN)
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    assert.equal(rpcCalls(calls).length, 0)
    assert.ok(!seen.some(p => p.startsWith('public_')), 'no view read')
  }, { auth: VALID }))

test('a missing service key still returns the text', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'mobile_detection', id: ID })
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    assert.equal(rpcCalls(calls).length, 0)
  }, { serviceKey: null }))

test('a listen_session reads its view and saves through set_session_insight only', () =>
  withFetch([[`public_listen_sessions?id=eq.${ID}&`, [{
    id: ID, insight: null, started_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2,
    species: [{ common_name: 'American Robin', confidence: 0.9 }],
  }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'listen_session', id: ID })
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    const read = seen.find(p => !p.startsWith('rpc/'))
    assert.ok(read.startsWith(`public_listen_sessions?id=eq.${ID}&`), read)
    assert.ok(!seen.some(p => p.startsWith('public_mobile_detections')), 'the detection view is not read')
    const rpcs = rpcCalls(calls)
    assert.deepEqual(rpcs.map(c => c.path), ['rpc/set_session_insight'])
    assert.deepEqual(rpcs[0].body, { session_id: ID, insight_text: 'An insight.' })
    assert.ok(!calls.some(c => c.path === 'rpc/set_detection_insight'))
  }))

test('a node_detection reads under the range gate and saves through set_node_detection_insight', () =>
  withFetch([
    [`detections?id=eq.${ID}&`, [{ ...DETECTION, id: ID, insight: null }]],
    ['nodes?id=eq.n-unlisted&', [{ id: 'n-unlisted', name: 'Willow Creek' }]],
  ], async (seen, calls) => {
    // scientific_name and is_dawn_chorus would reach this prompt as fallbacks if the body were passed.
    const out = await insight.insightForKind({
      kind: 'node_detection', id: ID, species_name: 'Injected Bird', location: 'spam',
      scientific_name: 'Injectus spamus', is_dawn_chorus: true,
    })
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    const read = seen.find(p => p.startsWith(`detections?id=eq.${ID}&`))
    assert.match(read, /range_status\.neq\.quarantined/)
    const prompt = promptOf(calls)
    assert.ok(!prompt.includes('Injected') && !prompt.includes('Injectus') && !prompt.includes('spam'), 'body fields ignored on the save path')
    assert.ok(!/dawn chorus active/i.test(prompt), 'body is_dawn_chorus ignored')
    const rpcs = rpcCalls(calls)
    assert.deepEqual(rpcs.map(c => c.path), ['rpc/set_node_detection_insight'])
    assert.deepEqual(rpcs[0].body, { detection_id: ID, insight_text: 'An insight.' })
    assert.equal(rpcs[0].headers.apikey, 'service')
  }))

test('a raw_label-only node row names its species from raw_label, not undefined', () =>
  withFetch([
    [`detections?id=eq.${ID}&`, [{ ...DETECTION, id: ID, insight: null, species_name: null, raw_label: 'American Robin_Turdus migratorius' }]],
    ['nodes?id=eq.n-unlisted&', [{ id: 'n-unlisted', name: 'Willow Creek' }]],
  ], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'node_detection', id: ID })
    assert.equal(out.status, 200, JSON.stringify(out))
    const prompt = promptOf(calls)
    assert.match(prompt, /Species: American Robin \(Turdus migratorius\)/)
    assert.ok(!prompt.includes('undefined'), 'no undefined in the prompt')
    assert.deepEqual(rpcCalls(calls).map(c => c.path), ['rpc/set_node_detection_insight'])
  }))

test('a node row with no species name and no raw_label is refused and saves nothing', () =>
  withFetch([
    [`detections?id=eq.${ID}&`, [{ ...DETECTION, id: ID, insight: null, species_name: '  ', raw_label: null }]],
  ], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'node_detection', id: ID, species_name: 'Injected Bird' })
    assert.equal(out.status, 422, JSON.stringify(out))
    assert.equal(claudeCalls(calls).length, 0)
    assert.equal(rpcCalls(calls).length, 0)
  }))

test('an unknown kind and a non-UUID id are 400', () =>
  withFetch([], async (seen, calls) => {
    for (const body of [
      { kind: 'session', id: ID },
      { kind: '__proto__', id: ID },
      { kind: 'toString', id: ID },
      { kind: 'listen_session', id: '1; drop' },
      { kind: 'listen_session', id: `${ID}&insight=eq.x` },
      { kind: 'listen_session' },
    ]) {
      const out = await insight.insightForKind(body)
      assert.equal(out?.status, 400, JSON.stringify(body))
    }
    assert.equal(calls.length, 0, 'no fetch at all')
  }))

test('vocabulary limits reach the prompt', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [{
    ...ROBIN_ROW,
    species: [
      { common_name: 'Visit spam.example', confidence: 0.99 },
      { common_name: 'American Robin', confidence: 0.9, note: 'spam' },
    ],
    habitat_type: 'my spam',
  }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'mobile_detection', id: ID })
    assert.equal(out.status, 200, JSON.stringify(out))
    const prompt = promptOf(calls)
    assert.ok(!prompt.includes('spam'), prompt)
    assert.ok(!prompt.includes('Habitat:'), 'no habitat line')
    assert.match(prompt, /American Robin \(Turdus migratorius\)/)
  }))

test('the floor and hidden filter apply on the server', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [{
    ...ROBIN_ROW,
    species: [{ common_name: 'American Robin', confidence: 0.2 }, { common_name: 'Dog', confidence: 0.9 }],
  }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'mobile_detection', id: ID })
    assert.equal(out.status, 200, JSON.stringify(out))
    const prompt = promptOf(calls)
    assert.match(prompt, /BirdNET did not confidently identify any birds/)
    assert.ok(!prompt.includes('American Robin'), 'below the floor')
    assert.ok(!prompt.includes('Dog'), 'hidden species')
    assert.match(prompt, /Gambel Oak/, 'the server-fetched nearby block is used')
  }, { inat: ONE_PLANT }))

test('a session below the floor is saved from the server-fetched nearby', () =>
  withFetch([[`public_listen_sessions?id=eq.${ID}&`, [{
    id: ID, insight: null, started_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2,
    species: [{ common_name: 'American Robin', confidence: 0.1 }],
  }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'listen_session', id: ID })
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    assert.ok(calls.some(c => c.url.startsWith('https://api.inaturalist.org/')), 'iNat fetched by the server')
    assert.deepEqual(rpcCalls(calls).map(c => c.path), ['rpc/set_session_insight'])
  }, { inat: ONE_PLANT }))

test('with no species and iNat failing nothing is saved', () =>
  withFetch([[`public_listen_sessions?id=eq.${ID}&`, [{
    id: ID, insight: null, started_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2, species: [],
  }]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'listen_session', id: ID })
    assert.deepEqual(out, { status: 400, body: { error: 'species or nearby required' } })
    assert.equal(claudeCalls(calls).length, 0)
    assert.equal(rpcCalls(calls).length, 0)
  }, { inat: { status: 500, body: {} } }))

test('a Claude error is 502 and saves nothing', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
    const out = await insight.insightForKind({ kind: 'mobile_detection', id: ID })
    assert.deepEqual(out, { status: 502, body: { error: 'Claude API error' } })
    assert.equal(rpcCalls(calls).length, 0)
  }, { claude: { status: 500, body: { error: 'overloaded' } } }))

test('the handler routes a kind request through insightForKind', () =>
  withFetch([[`public_mobile_detections?id=eq.${ID}&`, [ROBIN_ROW]]], async (seen, calls) => {
    const res = fakeRes()
    await insight.default({ method: 'POST', body: { kind: 'mobile_detection', id: ID, mobile: true } }, res)
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
    assert.deepEqual(res.payload, { insight: 'An insight.' })
    assert.deepEqual(rpcCalls(calls).map(c => c.path), ['rpc/set_detection_insight'])
  }))

test('the handler answers a missing or non-object body without throwing', () =>
  withFetch([], async (seen, calls) => {
    for (const body of [undefined, null, 'kind']) {
      const res = fakeRes()
      await insight.default({ method: 'POST', body }, res)
      assert.equal(res.statusCode, 400, String(body))
    }
    assert.equal(rpcCalls(calls).length, 0)
  }))

test('KINDS maps each kind to its own view and rpc', () => {
  assert.deepEqual(insight.KINDS, {
    mobile_detection: { view: 'public_mobile_detections', time: 'detected_at', rpc: 'set_detection_insight', idArg: 'detection_id' },
    listen_session: { view: 'public_listen_sessions', time: 'started_at', rpc: 'set_session_insight', idArg: 'session_id' },
    node_detection: { rpc: 'set_node_detection_insight', idArg: 'detection_id' },
  })
})

test('caller text without a token is 401 and pays for nothing', () =>
  assertRefused({ headers: {} }, { status: 401, body: SIGN_IN }))

test('a rejected token is 401; an unreachable check is 503', async () => {
  await assertRefused(SIGNED_IN, { status: 401, body: { error: 'Invalid or expired session' } }, { status: 401, body: {} })
  await assertRefused(SIGNED_IN, { status: 503, body: { error: 'Could not check your session, try again' } }, 'throw')
})

test('a signed-in preview generates and saves nothing', () =>
  withFetch([], async (seen, calls) => {
    const out = await post(PREVIEW, SIGNED_IN)
    assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } })
    assert.equal(claudeCalls(calls).length, 1)
    assert.equal(rpcCalls(calls).length, 0)
  }, { auth: VALID }))

test('a Claude error on a signed-in preview is 502', () =>
  withFetch([], async (seen, calls) => {
    const out = await post(PREVIEW, SIGNED_IN)
    assert.deepEqual(out, { status: 502, body: { error: 'Claude API error' } })
    assert.equal(authCalls(calls).length, 1, 'the caller was checked')
    assert.equal(rpcCalls(calls).length, 0)
  }, { auth: VALID, claude: { status: 500, body: { error: 'overloaded' } } }))

test('the signed-in prompt is bounded', async () => {
  const nearby = { total_species: 9, groups: [], top: [{ name: 'InjectedTaxon', iconic: 'Plantae' }] }
  await withFetch([], async (seen, calls) => {
    const out = await post({
      ...PREVIEW,
      species: [...PREVIEW.species, { common_name: 'Injected Bird', confidence: 1 }],
      habitat_type: 'spam', nearby, observer_notes: 'n'.repeat(1000) + 'TAIL',
    }, SIGNED_IN)
    assert.equal(out.status, 200, JSON.stringify(out))
    const prompt = promptOf(calls)
    for (const banned of [/Injected Bird/, /spam/, /InjectedTaxon/, /TAIL/]) assert.doesNotMatch(prompt, banned)
    assert.ok(prompt.includes(`"${'n'.repeat(1000)}"`), 'notes cut at exactly 1,000 characters')
    assert.equal(insight.NOTES_MAX, 1000)
    assert.match(prompt, /Gambel Oak/, 'the server-fetched nearby block is used')
  }, { auth: VALID, inat: ONE_PLANT })

  await withFetch([], async (seen, calls) => {
    const out = await post({ ...PREVIEW, observer_notes: { a: 1 } }, SIGNED_IN)
    assert.equal(out.status, 200, JSON.stringify(out))
    assert.doesNotMatch(promptOf(calls), /own notes|\[object/)
  }, { auth: VALID })

  // The cut falls inside the emoji.
  await withFetch([], async (seen, calls) => {
    const out = await post({ ...PREVIEW, observer_notes: 'n'.repeat(999) + '\u{1F426}' }, SIGNED_IN)
    assert.equal(out.status, 200, JSON.stringify(out))
    assert.ok(promptOf(calls).isWellFormed(), 'no half emoji is sent')
  }, { auth: VALID })

  // With no coordinates there is nothing to fetch, and the caller's nearby does not stand in.
  await withFetch([], async (seen, calls) => {
    const out = await post({ mobile: true, detected_at: PREVIEW.detected_at, species: [], nearby }, SIGNED_IN)
    assert.deepEqual(out, { status: 400, body: { error: 'species or nearby required' } })
    assert.equal(claudeCalls(calls).length, 0)
  }, { auth: VALID })
})

test('notes on a public row stay out of the prompt', () =>
  withFetch([['public_mobile_detections?', [{ ...ROBIN_ROW, observer_notes: 'ROW NOTES' }]]], async (seen, calls) => {
    const out = await post({ kind: 'mobile_detection', id: ID, observer_notes: 'BODY NOTES' })
    assert.equal(out.status, 200, JSON.stringify(out))
    assert.doesNotMatch(promptOf(calls), /NOTES|own notes/)
  }))

test('no species, nearby found', () =>
  withFetch([], async (seen, calls) => {
    const out = await post({ ...PREVIEW, species: [] }, SIGNED_IN)
    assert.equal(out.status, 200, JSON.stringify(out))
    assert.match(promptOf(calls), /Gambel Oak/)
  }, { auth: VALID, inat: ONE_PLANT }))

test('no species and nothing found nearby is 400, and nothing is generated or saved', async () => {
  const quiet = { ...ROBIN_ROW, species: [] }
  for (const [routes, body, req] of [
    [[], { ...PREVIEW, species: [] }, SIGNED_IN],
    [[['public_mobile_detections?', [quiet]]], { kind: 'mobile_detection', id: ID }, {}],
  ]) {
    await withFetch(routes, async (seen, calls) => {
      const out = await post(body, req)
      assert.deepEqual(out, { status: 400, body: { error: 'species or nearby required' } })
      assert.equal(claudeCalls(calls).length, 0)
      assert.equal(rpcCalls(calls).length, 0)
    }, { auth: VALID, inat: { status: 200, body: { total_results: 0, results: [] } } })
  }
})

test('a signed-in body with no timestamp is 400', () =>
  withFetch([], async (seen, calls) => {
    const { detected_at, ...body } = PREVIEW // eslint-disable-line no-unused-vars
    const out = await post(body, SIGNED_IN)
    assert.deepEqual(out, { status: 400, body: { error: 'detected_at is not an ISO-8601 timestamp' } })
    assert.deepEqual(paidCalls(calls), [])
  }, { auth: VALID }))

test('an unreadable node detection is 404, signed in or not', async () => {
  const body = { kind: 'node_detection', id: ID, species_name: 'American Robin', location: 'spam' }
  for (const opts of [{}, { readStatus: 500 }, { readThrow: true }]) {
    await withFetch([], async (seen, calls) => {
      for (const req of [{}, SIGNED_IN]) {
        const out = await post(body, req)
        assert.deepEqual(out, { status: 404, body: { error: 'detection not found' } })
      }
      assert.deepEqual(paidCalls(calls), [])
      assert.equal(authCalls(calls).length, 0)
      assert.equal(rpcCalls(calls).length, 0)
    }, opts)
  }
})

test('only mobile: true asks for a preview', () =>
  withFetch([], async (seen, calls) => {
    for (const mobile of ['true', 1, [], {}, false, null]) {
      const out = await post({ ...PREVIEW, mobile }, SIGNED_IN)
      assert.deepEqual(out, { status: 400, body: { error: 'kind or mobile required' } }, JSON.stringify(mobile))
    }
    assert.equal(calls.length, 0)
  }))

test('a body with neither kind nor mobile is 400', () =>
  withFetch([], async (seen, calls) => {
    for (const body of [{ species_name: 'American Robin', location: 'x' }, { detection_id: 'd1' }, { ...PREVIEW, mobile: false }]) {
      const out = await post(body, SIGNED_IN)
      assert.deepEqual(out, { status: 400, body: { error: 'kind or mobile required' } }, JSON.stringify(body))
    }
    assert.equal(calls.length, 0, 'no fetch at all')
  }))

// No opts.auth here, so any session check fails the test.
test('a public row needs no token and makes no auth call', async () => {
  const routes = [
    ['public_mobile_detections?', [ROBIN_ROW]],
    ['public_listen_sessions?', [{ ...ROBIN_ROW, started_at: ROBIN_ROW.detected_at }]],
    ['detections?id=eq.', [{ ...DETECTION, id: ID, insight: null }]],
    ['nodes?id=eq.n-unlisted&', [{ id: 'n-unlisted', name: 'Willow Creek' }]],
  ]
  await withFetch(routes, async (seen, calls) => {
    for (const kind of Object.keys(insight.KINDS)) {
      for (const req of [{}, SIGNED_IN]) {
        const out = await post({ kind, id: ID, mobile: true }, req)
        assert.deepEqual(out, { status: 200, body: { insight: 'An insight.' } }, kind)
      }
    }
    assert.equal(authCalls(calls).length, 0)
  })
})
