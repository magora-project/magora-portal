// saveInsight writes through the service_role-only insight RPCs and never throws.
// Run: node --test api/_insight/save.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { saveInsight } from './save.mjs'

const ENV_KEYS = ['VITE_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VITE_SUPABASE_ANON_KEY']
const SID = '11111111-1111-4111-8111-111111111111'

async function withEnv(env, fetchImpl, fn) {
  const realFetch = globalThis.fetch
  const realError = console.error
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  Object.assign(process.env, env)
  const calls = []
  const errors = []
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return fetchImpl(url, init) }
  console.error = (...a) => { errors.push(a.join(' ')) }
  try {
    return await fn({ calls, errors })
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const ENV = { VITE_SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_ROLE_KEY: 'service', VITE_SUPABASE_ANON_KEY: 'anon' }

test('saveInsight posts with the service key', () =>
  withEnv(ENV, async () => ({ ok: true, status: 204 }), async ({ calls }) => {
    const ok = await saveInsight('set_session_insight', { session_id: SID, insight_text: 't' })
    assert.equal(ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://sb.test/rest/v1/rpc/set_session_insight')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers.apikey, 'service')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer service')
    assert.equal(calls[0].init.body, JSON.stringify({ session_id: SID, insight_text: 't' }))
    assert.ok(!JSON.stringify(calls[0].init.headers).includes('anon'), 'anon key is in no header')
  }))

test('saveInsight without the key saves nothing', () =>
  withEnv({ VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon' }, async () => ({ ok: true }), async ({ calls, errors }) => {
    const ok = await saveInsight('set_session_insight', { session_id: SID, insight_text: 't' })
    assert.equal(ok, false)
    assert.equal(calls.length, 0)
    assert.ok(errors.some(e => e.includes('SUPABASE_SERVICE_ROLE_KEY')), errors.join('|'))
  }))

test('saveInsight on a 500 returns false', () =>
  withEnv(ENV, async () => ({ ok: false, status: 500, text: async () => 'boom' }), async ({ errors }) => {
    const ok = await saveInsight('set_session_insight', { session_id: SID, insight_text: 'secret-body' })
    assert.equal(ok, false)
    assert.ok(errors.length >= 1)
    assert.ok(!errors.join('|').includes('secret-body') && !errors.join('|').includes('service'), 'log holds neither body nor key')
  }))

test('saveInsight returns false when fetch rejects', () =>
  withEnv(ENV, async () => { throw new Error('network down') }, async () => {
    assert.equal(await saveInsight('set_session_insight', { session_id: SID, insight_text: 't' }), false)
  }))
