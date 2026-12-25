// The batch cron writes through service_role-only RPCs, so it must send the service key.
// Run: node --test api/insight-batch.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import handler from './insight-batch.js'

const ENV_KEYS = ['VITE_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VITE_SUPABASE_ANON_KEY', 'CRON_SECRET', 'ANTHROPIC_API_KEY']

async function run(env, fn, extraRoutes = []) {
  const realFetch = globalThis.fetch
  const realError = console.error
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  Object.assign(process.env, { VITE_SUPABASE_URL: 'https://sb.test', CRON_SECRET: 'c', ANTHROPIC_API_KEY: 'ak', ...env })
  const calls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    calls.push({ url: u, init })
    for (const [match, reply] of extraRoutes) if (match(u)) return reply()
    if (u === 'https://api.anthropic.com/v1/messages/batches?limit=20') return new Response(JSON.stringify({ data: [] }), { status: 200 })
    if (u.endsWith('rpc/claim_node_insights')) return new Response(JSON.stringify([]), { status: 200 })
    return new Response('unrouted', { status: 404 })
  }
  console.error = () => {}
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

function call() {
  const out = {}
  const res = { status(c) { out.status = c; return res }, json(b) { out.body = b; return res } }
  return handler({ headers: { authorization: 'Bearer c' } }, res).then(() => out)
}

test('the batch cron sends the service key to claim_node_insights', () =>
  run({ SUPABASE_SERVICE_ROLE_KEY: 'service', VITE_SUPABASE_ANON_KEY: 'anon' }, async calls => {
    const out = await call()
    assert.equal(out.status, 200, JSON.stringify(out.body))
    const rpc = calls.find(c => c.url.endsWith('rpc/claim_node_insights'))
    assert.ok(rpc, 'claim_node_insights was called')
    assert.equal(rpc.init.headers.apikey, 'service')
    assert.equal(rpc.init.headers.Authorization, 'Bearer service')
  }))

test('the batch cron without the key fails the run', () =>
  run({ VITE_SUPABASE_ANON_KEY: 'anon' }, async calls => {
    const out = await call()
    assert.equal(out.status, 500)
    assert.ok(!calls.some(c => c.url.includes('rpc/')), 'no rpc fetch was made')
  }))

test('the batch cron drains a finished batch whose write returns no body, then claims', () =>
  run({ SUPABASE_SERVICE_ROLE_KEY: 'service', VITE_SUPABASE_ANON_KEY: 'anon' }, async calls => {
    const out = await call()
    assert.equal(out.status, 200, JSON.stringify(out.body))
    assert.equal(out.body.drained, 1)
    assert.equal(out.body.submitted, 0)
    const write = calls.findIndex(c => c.url.endsWith('rpc/set_node_detection_insight'))
    const claim = calls.findIndex(c => c.url.endsWith('rpc/claim_node_insights'))
    assert.ok(write >= 0, 'the write was called')
    assert.ok(claim > write, 'claim_node_insights ran after the write')
    assert.equal(calls[write].init.body, '{"detection_id":"d1","insight_text":"insight"}')
  }, [
    [u => u === 'https://api.anthropic.com/v1/messages/batches?limit=20', () => new Response(JSON.stringify({ data: [{ id: 'b1', processing_status: 'ended', results_url: 'https://api.anthropic.com/r/b1', created_at: new Date().toISOString() }] }), { status: 200 })],
    [u => u === 'https://api.anthropic.com/r/b1', () => new Response(JSON.stringify({ custom_id: 'det_d1', result: { type: 'succeeded', message: { content: [{ text: 'insight' }] } } }), { status: 200 })],
    [u => u.endsWith('rpc/set_node_detection_insight'), () => new Response(null, { status: 204 })],
  ]))
