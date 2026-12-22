// The server-side writers that call service_role-only RPCs must authenticate with the service
// role key, never the anon key, and must refuse to call without it.
// Run: node api/service-role-rpc.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sbRpc as pulseRpc, pgFetch as pulseFetch } from './_pulse/db.js'
import { sbRpc as batchRpc } from './insight-batch.js'

const ENV_KEYS = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']

async function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const real = globalThis.fetch
  for (const k of ENV_KEYS) delete process.env[k]
  Object.assign(process.env, env)
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} })
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    await fn(calls)
  } finally {
    globalThis.fetch = real
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

// Stubs fetch to reply with `new Response(body, { status })` for every request, then runs fn(calls).
// Generic over which rpc is called, so any sbRpc helper can reuse it.
async function withReply(body, status, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const real = globalThis.fetch
  for (const k of ENV_KEYS) delete process.env[k]
  Object.assign(process.env, FULL)
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} })
    return new Response(body, { status })
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = real
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const FULL = { VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key' }
const NO_SERVICE = { VITE_SUPABASE_URL: 'https://sb.test', VITE_SUPABASE_ANON_KEY: 'anon-key' }

for (const [label, rpc, fn] of [
  ['_pulse/db.js sbRpc', pulseRpc, 'upsert_pulse'],
  ['_pulse/db.js sbRpc', pulseRpc, 'set_pulse_narrative'],
  ['insight-batch.js sbRpc', batchRpc, 'claim_node_insights'],
  ['insight-batch.js sbRpc', batchRpc, 'set_node_detection_insight'],
]) {
  test(`${label} calls ${fn} with the service role key`, async () => {
    await withEnv(FULL, async calls => {
      await rpc(fn, {})
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, `https://sb.test/rest/v1/rpc/${fn}`)
      assert.equal(calls[0].headers.apikey, 'service-key')
      assert.equal(calls[0].headers.Authorization, 'Bearer service-key')
    })
  })

  test(`${label} refuses ${fn} without the service role key and makes no request`, async () => {
    await withEnv(NO_SERVICE, async calls => {
      await assert.rejects(rpc(fn, {}), /SUPABASE_SERVICE_ROLE_KEY required/)
      assert.equal(calls.length, 0)
    })
  })
}

test('insight-batch.js sbRpc resolves null on 204 with an empty body', () =>
  withReply(null, 204, async () => {
    assert.equal(await batchRpc('set_node_detection_insight', {}), null)
  }))

test('insight-batch.js sbRpc resolves null on 200 with an empty body', () =>
  withReply('', 200, async () => {
    assert.equal(await batchRpc('set_node_detection_insight', {}), null)
  }))

test('insight-batch.js sbRpc parses JSON replies', async () => {
  await withReply('[]', 200, async () => {
    assert.deepEqual(await batchRpc('claim_node_insights', {}), [])
  })
  await withReply('{"a":1}', 200, async () => {
    assert.deepEqual(await batchRpc('claim_node_insights', {}), { a: 1 })
  })
})

test('insight-batch.js sbRpc rejects a non-JSON body', () =>
  withReply('oops', 200, async () => {
    await assert.rejects(batchRpc('claim_node_insights', {}), SyntaxError)
  }))

test('_pulse/db.js sbRpc resolves null on 204 with an empty body', () =>
  withReply(null, 204, async () => {
    assert.equal(await pulseRpc('set_pulse_narrative', {}), null)
  }))

test('_pulse/db.js sbRpc resolves null on 200 with an empty body', () =>
  withReply('', 200, async () => {
    assert.equal(await pulseRpc('set_pulse_narrative', {}), null)
  }))

test('_pulse/db.js sbRpc parses JSON replies', async () => {
  await withReply('[]', 200, async () => {
    assert.deepEqual(await pulseRpc('upsert_pulse', {}), [])
  })
  await withReply('{"a":1}', 200, async () => {
    assert.deepEqual(await pulseRpc('upsert_pulse', {}), { a: 1 })
  })
})

test('_pulse/db.js sbRpc rejects a non-JSON body', () =>
  withReply('oops', 200, async () => {
    await assert.rejects(pulseRpc('upsert_pulse', {}), SyntaxError)
  }))

for (const [label, rpc, fn] of [
  ['insight-batch.js sbRpc', batchRpc, 'set_node_detection_insight'],
  ['_pulse/db.js sbRpc', pulseRpc, 'set_pulse_narrative'],
]) {
  test(`${label} still throws status and body on a non-2xx reply`, () =>
    withReply('permission denied', 401, async () => {
      await assert.rejects(rpc(fn, {}), { message: `rpc ${fn}: 401 permission denied` })
    }))
}

test('_pulse/db.js reads stay on the anon key', async () => {
  await withEnv(FULL, async calls => {
    await pulseFetch('pulses?select=id', true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].headers.apikey, 'anon-key')
  })
})

// The backfill script runs at import, so it is spawned with fetch stubbed by a preload module:
// no network, and every request is logged to stderr as `FETCH <url> key=<apikey>`.
const FETCH_STUB = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  process.stderr.write('FETCH ' + u + ' key=' + ((init.headers || {}).apikey || '') + '\\n')
  let body = '[]'
  if (u.includes('api.ebird.org')) body = JSON.stringify([{ sciName: 'Turdus migratorius', comName: 'American Robin', speciesCode: 'amerob', familySciName: 'Turdidae', order: 'Passeriformes' }])
  else if (u.includes('/rest/v1/species?')) body = JSON.stringify([{ id: 's1', common_name: 'American Robin', scientific_name: 'Turdus migratorius' }])
  else if (u.includes('/rest/v1/rpc/')) body = ''
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
}
`)}`

function runBackfill(args, env) {
  const script = fileURLToPath(new URL('../scripts/backfill_ebird_taxonomy.mjs', import.meta.url))
  const r = spawnSync(process.execPath, ['--import', FETCH_STUB, script, ...args], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
    timeout: 10000,
  })
  const fetches = (r.stderr.match(/^FETCH .*$/gm) || [])
  return { ...r, fetches }
}

test('backfill_ebird_taxonomy.mjs --apply exits before any request when only the anon key is set', () => {
  const r = runBackfill(['--apply'], NO_SERVICE)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /SUPABASE_SERVICE_ROLE_KEY/)
  assert.deepEqual(r.fetches, [])
})

test('backfill_ebird_taxonomy.mjs dry run works with only the anon key, reading on it', () => {
  const r = runBackfill([], NO_SERVICE)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /DRY RUN/)
  assert.ok(r.fetches.some(f => f.includes('/rest/v1/species?') && f.endsWith('key=anon-key')), r.stderr)
  assert.ok(!r.fetches.some(f => f.includes('/rest/v1/rpc/')), r.stderr)
})

test('backfill_ebird_taxonomy.mjs --apply reads on the anon key and writes with the service role key', () => {
  const r = runBackfill(['--apply'], FULL)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.fetches.some(f => f.includes('/rest/v1/species?') && f.endsWith('key=anon-key')), r.stderr)
  const writes = r.fetches.filter(f => f.includes('/rest/v1/rpc/set_species_taxonomy'))
  assert.equal(writes.length, 1, r.stderr)
  assert.ok(writes[0].endsWith('key=service-key'), writes[0])
})
