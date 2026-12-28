// Node registration. The session check (spec 2026-12-26 §3.3): a missing or rejected token is 401, a check
// that could not be made is 503, and owner_id comes from the token. Then the input check, the refusals
// passed through and the operator alert (spec 2026-12-27 §3.6 to §3.8).
// Run: node api/register-node.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { CALL_TIMEOUT_MS } from '../supabase/functions/provision-node/provision.js'
import handler, { PROVISION_TIMEOUT_MS } from './register-node.js'

const ENV = {
  VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon', PROVISION_SECRET: 'provision-secret',
  SLACK_WEBHOOK_URL: 'https://hooks.test/webhook-secret',
}
const AUTH = 'https://sb.test/auth/v1/user'
const NODES = 'https://sb.test/rest/v1/nodes?'
const PROVISION = 'https://sb.test/functions/v1/provision-node'
const WEBHOOK = ENV.SLACK_WEBHOOK_URL
const SIGNED_IN = { authorization: 'Bearer user-token', host: 'portal.test' }
const BODY = { name: 'Willow Creek', hardware_type: 'rpi-4', lat: 40.1, lon: -105.2, habitat_type: 'wetland' }
const CREDENTIALS = { node_id: 'node-id-1', email: 'node-x@magora.internal', password: 'node-password' }
const SECRET = /hooks\.test|webhook-secret|magora\.internal|node-password|user-token|steward@|provision-secret/

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body })

// auth(), nodes(), provision() and webhook() answer their requests. fn receives every request made, a
// nodes read as just NODES with its query beside it. A URL outside the named ones fails the test. webhook
// null means SLACK_WEBHOOK_URL is not set.
function withFetch(auth, fn, {
  nodes = () => reply(200, []), provision = () => reply(200, CREDENTIALS), webhook = () => reply(200, 'ok'),
} = {}) {
  const real = globalThis.fetch
  const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
  Object.assign(process.env, ENV)
  if (!webhook) delete process.env.SLACK_WEBHOOK_URL
  const calls = []
  const unexpected = []
  globalThis.fetch = async (url, init = {}) => {
    const [u, query] = String(url).startsWith(NODES) ? [NODES, String(url).slice(NODES.length)] : [String(url)]
    calls.push({ url: u, query, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    if (u === AUTH) return auth()
    if (u === NODES) return nodes()
    if (u === PROVISION) return provision(init)
    if (webhook && u === WEBHOOK) return webhook(init)
    unexpected.push(u)
    throw new Error(`unexpected fetch in test: ${u}`)
  }
  return Promise.resolve()
    .then(() => fn(calls))
    .then(() => assert.deepEqual(unexpected, [], 'no request left the named URLs'))
    .finally(() => {
      globalThis.fetch = real
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })
}

async function post(req) {
  const res = { statusCode: null, payload: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = obj => { res.payload = obj; return res }
  await handler({ method: 'POST', body: BODY, ...req }, res)
  return res
}

function assertRefused(res, status, error, calls, urls) {
  assert.equal(res.statusCode, status, JSON.stringify(res.payload))
  assert.deepEqual(res.payload, { error })
  assert.deepEqual(calls.map(c => c.url), urls)
}

const noAuth = () => { throw new Error('the auth service was not expected to be asked') }

test('no token is 401', () =>
  withFetch(noAuth, async calls => {
    assertRefused(await post({ headers: {} }), 401, 'Sign in to register a node', calls, [])
  }))

test('no headers object is 401', () =>
  withFetch(noAuth, async calls => {
    assertRefused(await post({}), 401, 'Sign in to register a node', calls, [])
  }))

// The refusing answer names a user, so only its status can refuse it.
test('a rejected token is 401', () =>
  withFetch(() => reply(403, { id: 'u1' }), async calls => {
    assertRefused(await post({ headers: SIGNED_IN }), 401, 'Invalid or expired session', calls, [AUTH])
  }))

test('an accepted token with no user id is 401', () =>
  withFetch(() => reply(200, {}), async calls => {
    assertRefused(await post({ headers: SIGNED_IN }), 401, 'Invalid or expired session', calls, [AUTH])
  }))

test('a failed session check is logged without the token', async t => {
  const log = t.mock.method(console, 'error', () => {})
  await withFetch(() => { throw new TypeError('bad header value: Bearer user-token') }, async () => {
    assert.equal((await post({ headers: SIGNED_IN })).statusCode, 503)
  })
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [['session check failed:', 'TypeError']])
})

test('an unreachable auth service is 503', () =>
  withFetch(() => { throw new TypeError('fetch failed') }, async calls => {
    assertRefused(await post({ headers: SIGNED_IN }), 503, 'Could not check your session, try again', calls, [AUTH])
  }))

test('an unreadable auth answer is 503', () =>
  withFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }),
    async calls => {
      assertRefused(await post({ headers: SIGNED_IN }), 503, 'Could not check your session, try again', calls, [AUTH])
    }))

test('owner_id comes from the token', () =>
  withFetch(() => reply(200, { id: 'u1' }), async calls => {
    const res = await post({ headers: SIGNED_IN, body: { ...BODY, owner_id: 'someone-else' } })
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload))
    assert.equal(calls[0].url, AUTH)
    assert.deepEqual(calls[0].headers, { apikey: 'anon', Authorization: 'Bearer user-token' })
    const provisioned = calls.filter(c => c.url === PROVISION)
    assert.equal(provisioned.length, 1)
    assert.equal(provisioned[0].body.owner_id, 'u1')
  }))

const signedIn = () => reply(200, { id: 'u1', email: 'steward@example.test' })
const logged = log => log.mock.calls.map(c => c.arguments.map(String).join(' '))

test('bad input is 400 and reaches nothing but the session check', async () => {
  for (const [body, field] of [
    [{ ...BODY, name: 'a\nb' }, 'name'],
    [{ ...BODY, lat: 91 }, 'lat'],
    [{ ...BODY, hardware_type: 'pi' }, 'hardware_type'],
    [null, 'The request body'],
  ]) {
    await withFetch(signedIn, async calls => {
      const res = await post({ headers: SIGNED_IN, body })
      assert.equal(res.statusCode, 400, JSON.stringify(res.payload))
      assert.deepEqual(Object.keys(res.payload), ['error'])
      assert.ok(res.payload.error.startsWith(`${field} `), res.payload.error)
      assert.deepEqual(calls.map(c => c.url), [AUTH])
    })
  }
})

test('provision-node gets the parsed values and the owner from the token', () =>
  withFetch(signedIn, async calls => {
    const body = {
      ...BODY, name: '  Willow Creek ', elevation_m: null, elevation_unit: 'm', owner_id: 'someone-else', extra: 1,
    }
    assert.equal((await post({ headers: SIGNED_IN, body })).statusCode, 200)
    const [sent] = calls.filter(c => c.url === PROVISION)
    assert.deepEqual(sent.body, { ...BODY, elevation_m: null, elevation_unit: 'm', owner_id: 'u1' })
    assert.equal(sent.headers['x-provision-secret'], 'provision-secret')
  }))

test('a refusal is passed through and sends no alert', async t => {
  t.mock.method(console, 'error', () => {})
  for (const [status, code] of [
    [403, 'node_identity'], [403, 'account_hidden_node'], [429, 'account_limit'], [429, 'daily_limit'],
  ]) {
    const refusal = { error: `message for ${code}`, code }
    await withFetch(signedIn, async calls => {
      const res = await post({ headers: SIGNED_IN })
      assert.equal(res.statusCode, status)
      assert.deepEqual(res.payload, refusal)
      assert.deepEqual(calls.map(c => c.url), [AUTH, NODES, PROVISION])
    }, { provision: () => reply(status, refusal) })
  }
})

// Kept until the new provision-node is live (plan Task 7).
test('an account with 5 recent nodes is refused before provision-node', () =>
  withFetch(signedIn, async calls => {
    const res = await post({ headers: SIGNED_IN })
    assert.equal(res.statusCode, 429)
    assert.deepEqual(res.payload, {
      error: "Registration limit reached (5 nodes in 7 days). Get in touch if you're building more.", code: 'account_limit',
    })
    assert.deepEqual(calls.map(c => c.url), [AUTH, NODES])
    const query = new URLSearchParams(calls[1].query)
    assert.equal(query.get('owner_id'), 'eq.u1')
    const days = (Date.now() - new Date(query.get('created_at').replace('gte.', ''))) / 86400_000
    assert.ok(Math.abs(days - 7) < 0.01, `${days} days`)
  }, { nodes: () => reply(200, Array(5).fill({ id: 'n' })) }))

test('4 recent nodes, or a count that cannot be read, go on to provision-node', async () => {
  for (const nodes of [
    () => reply(200, Array(4).fill({ id: 'n' })), () => reply(500, {}), () => { throw new TypeError('fetch failed') },
  ]) {
    await withFetch(signedIn, async calls => {
      assert.equal((await post({ headers: SIGNED_IN })).statusCode, 200)
      assert.ok(calls.some(c => c.url === PROVISION))
    }, { nodes })
  }
})

// Rejects when the request's signal aborts, and otherwise never settles.
const untilAborted = ({ signal }) => new Promise((_, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason))
})
// The real limit is a minute, so the signal is made to fire at once and only asked for the right time.
for (const [what, provision, why] of [
  ['a request that fails', () => { throw new TypeError(`bad header value: ${ENV.PROVISION_SECRET}`) }, 'TypeError'],
  ['a request that is never answered', untilAborted, 'TimeoutError'],
  ['a body that never arrives', init => ({ ok: true, status: 200, json: () => untilAborted(init) }), 'TimeoutError'],
  ['an error whose body never arrives', init => ({ ok: false, status: 500, json: () => untilAborted(init) }), 'TimeoutError'],
  ['an answer cut off partway', () => ({ ok: false, status: 429, json: async () => { throw new TypeError('terminated') } }), 'TypeError'],
  ['a success without a node id', () => reply(200, { email: CREDENTIALS.email }), 'success without a node id'],
  ['a success of null', () => reply(200, null), 'success without a node id'],
  ['a success that is not JSON', () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON') } }), 'success without a node id'],
]) {
  test(`no usable answer from provision-node is a readable 502 and no alert: ${what}`, { timeout: 5000 }, async t => {
    const log = t.mock.method(console, 'error', () => {})
    const timeout = t.mock.method(AbortSignal, 'timeout', () => {
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), 20)
      return c.signal
    })
    await withFetch(signedIn, async calls => {
      assertRefused(await post({ headers: SIGNED_IN }), 502,
        'Registration did not finish. Please get in touch before trying again.', calls, [AUTH, NODES, PROVISION])
    }, { provision })
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[PROVISION_TIMEOUT_MS]])
    assert.deepEqual(logged(log), [`register-node: no usable answer from provision-node, a node may exist for account u1 ${why}`])
  })
}

test('the endpoint outwaits the five calls provision-node may make', () => {
  assert.ok(PROVISION_TIMEOUT_MS > 5 * CALL_TIMEOUT_MS)
})

// Only a refusal carries a code: a platform error's code and message stay on the server.
test('other upstream failures send no alert', async t => {
  t.mock.method(console, 'error', () => {})
  for (const [answer, status, error] of [
    [reply(401, { error: 'Unauthorized' }), 500, 'Registration is not configured'],
    [reply(500, { error: 'Provisioning failed' }), 500, 'Provisioning failed'],
    [reply(503, { code: 'BOOT_ERROR', message: 'internal detail' }), 503, 'Provisioning failed'],
    [{ ok: false, status: 502, json: async () => { throw new SyntaxError('an HTML page') } }, 502, 'Provisioning failed'],
  ]) {
    await withFetch(signedIn, async calls => {
      assertRefused(await post({ headers: SIGNED_IN }), status, error, calls, [AUTH, NODES, PROVISION])
    }, { provision: () => answer })
  }
})

test('a new node sends one alert', () =>
  withFetch(signedIn, async calls => {
    const res = await post({ headers: SIGNED_IN, body: { ...BODY, name: '<!channel>' } })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.payload, CREDENTIALS)
    assert.deepEqual(calls.map(c => c.url), [AUTH, NODES, PROVISION, WEBHOOK])
    const { text } = calls[3].body
    for (const part of [
      '&lt;!channel&gt;', '40.1, -105.2', 'https://portal.test/node/node-id-1', 'u1',
      "select public.hide_node('node-id-1', 'reason');",
    ]) assert.ok(text.includes(part), `${part} is missing from: ${text}`)
    assert.ok(!text.includes('<!channel>'), text)
    assert.doesNotMatch(text, SECRET)
  }))

// Each still answers with the credentials, and logs only the node id. Returns how long it took.
async function assertAlertFails(t, webhook, headers = SIGNED_IN) {
  const log = t.mock.method(console, 'error', () => {})
  // This timer also keeps Node running: the one behind AbortSignal.timeout does not.
  let guard
  const tooLate = new Promise((_, reject) => {
    guard = setTimeout(() => reject(new Error('no answer after 6 s')), 6000)
  })
  const start = performance.now()
  try {
    await withFetch(signedIn, async () => {
      const res = await Promise.race([post({ headers }), tooLate])
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.payload, CREDENTIALS)
    }, { webhook })
  } finally {
    clearTimeout(guard)
  }
  const lines = logged(log)
  assert.equal(lines.length, 1, `logged ${lines.length} lines: ${lines.join('; ')}`)
  assert.match(lines[0], /node-id-1/)
  assert.doesNotMatch(lines[0], SECRET)
  return performance.now() - start
}

test('a failed alert: the webhook rejects', t =>
  assertAlertFails(t, () => { throw new TypeError(`Failed to parse URL from ${WEBHOOK}`) }))

test('a failed alert: the webhook answers 500', t => assertAlertFails(t, () => reply(500, 'error')))

test('a failed alert: the webhook is not configured', t => assertAlertFails(t, null))

test('a failed alert: the webhook never answers', async t => {
  const elapsed = await assertAlertFails(t, init => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal.reason))
  }))
  assert.ok(elapsed >= 2500 && elapsed < 4500, `took ${Math.round(elapsed)} ms`)
})

test('a failed alert: building it throws', t =>
  assertAlertFails(t, () => reply(200, 'ok'), {
    authorization: SIGNED_IN.authorization,
    get host() { throw new Error(`${CREDENTIALS.password} ${WEBHOOK}`) },
  }))
