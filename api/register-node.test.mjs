// The session check in front of node registration (spec 2026-12-26 §3.3): a missing or rejected token is
// 401, a check that could not be made is 503, and owner_id comes from the token.
// Run: node api/register-node.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import handler from './register-node.js'

const ENV = {
  VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon', PROVISION_SECRET: 'provision',
}
const AUTH = 'https://sb.test/auth/v1/user'
const NODES = 'https://sb.test/rest/v1/nodes?'
const PROVISION = 'https://sb.test/functions/v1/provision-node'
const SIGNED_IN = { authorization: 'Bearer user-token' }
const BODY = { name: 'Willow Creek', hardware_type: 'pi', lat: 40.1, lon: -105.2, habitat_type: 'riparian' }

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body })

// auth() answers the auth request. fn receives every request made. A URL outside the named ones fails
// the test.
function withFetch(auth, fn) {
  const real = globalThis.fetch
  const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
  Object.assign(process.env, ENV)
  const calls = []
  const unexpected = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    if (u === AUTH) return auth()
    if (u.startsWith(NODES)) return reply(200, [])
    if (u === PROVISION) return reply(200, { node_id: 'n1' })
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
