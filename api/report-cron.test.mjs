// report-cron must refuse every request unless CRON_SECRET is set and the bearer matches.
// Run: node --test api/report-cron.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import handler from './report-cron.js'

async function run(secret, fn) {
  const realFetch = globalThis.fetch
  const saved = process.env.CRON_SECRET
  if (secret === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = secret
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return { ok: false, status: 500 }
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = realFetch
    if (saved === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = saved
  }
}

function call(req) {
  const out = {}
  const res = { status(c) { out.status = c; return res }, json(b) { out.body = b; return res } }
  return handler(req, res).then(() => out)
}

const query = { cadence: 'bogus' }

test('unset secret, no header -> 401', () =>
  run(undefined, async calls => {
    const out = await call({ headers: {}, query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('unset secret, "Bearer undefined" -> 401', () =>
  run(undefined, async calls => {
    const out = await call({ headers: { authorization: 'Bearer undefined' }, query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('empty secret, "Bearer " -> 401', () =>
  run('', async calls => {
    const out = await call({ headers: { authorization: 'Bearer ' }, query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('wrong bearer -> 401', () =>
  run('s3', async calls => {
    const out = await call({ headers: { authorization: 'Bearer nope' }, query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('set secret, no header -> 401', () =>
  run('s3', async calls => {
    const out = await call({ headers: {}, query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('no headers object -> 401', () =>
  run('s3', async calls => {
    const out = await call({ query })
    assert.equal(out.status, 401)
    assert.equal(calls.length, 0)
  }))

test('right bearer passes the check -> 400', () =>
  run('s3', async calls => {
    const out = await call({ headers: { authorization: 'Bearer s3' }, query })
    assert.equal(out.status, 400)
    assert.match(out.body.error, /unsupported cadence/)
    assert.equal(calls.length, 0)
  }))

// The per-node read (`nodes?id=eq.`) failing after the list was read: nothing can be authored, and the
// period is not asked for again, so the digest must say so.
const PARTIAL = {
  payload: {}, narrative: 'Stored.', voice: 'node', model: 'm',
  generated_at: '2020-06-01T00:00:00Z', narrated_at: '2020-06-01T00:00:01Z',
}
const FINAL = { ...PARTIAL, generated_at: '2999-01-01T00:00:00Z', narrated_at: '2999-01-01T00:00:01Z' }

// answer(url) => { ok, body } overrides the reply for one request.
async function cron(cadence, nodeRead, stored, answer) {
  return run('s3', async () => {
    const calls = []
    globalThis.fetch = async url => {
      const u = String(url)
      calls[calls.length] = u
      const own = answer?.(u)
      if (own) {
        return {
          ok: own.ok, status: own.ok ? 200 : 500, json: async () => own.body, text: async () => JSON.stringify(own.body),
          headers: { get: () => null },
        }
      }
      const rows = u.includes('/nodes?select=') ? [{ id: 'n1', name: 'Creek', is_active: true }]
        : u.includes('/nodes?id=') ? nodeRead
        : u.includes('/node_reports?') ? stored
        : []
      return {
        ok: rows !== null, status: rows ? 200 : 500, json: async () => rows, text: async () => '"p1"',
        headers: { get: () => null },
      }
    }
    const warn = console.warn
    const warnings = []
    console.warn = (...args) => { warnings[warnings.length] = args.join(' ') }
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
    try {
      const out = await call({ headers: { authorization: 'Bearer s3' }, query: { cadence } })
      return { ...out, calls, warnings }
    } finally {
      console.warn = warn
      if (key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
      else process.env.SUPABASE_SERVICE_ROLE_KEY = key
    }
  })
}
const counts = ({ generated, cached, quiet, errors }) => ({ generated, cached, quiet, errors })

for (const cadence of ['daily', 'seasonal', 'annual']) {
  for (const [what, stored] of [['no row', []], ['a partial row', [PARTIAL]]]) {
    test(`${cadence}: a failed node read with ${what} is an error in the digest`, async () => {
      const out = await cron(cadence, null, stored)
      assert.equal(out.status, 200)
      assert.deepEqual(counts(out.body), { generated: 0, cached: 0, quiet: 0, errors: 1 })
      assert.match(out.body.digest, /1 errors/)
      assert.deepEqual(out.warnings, [`report-cron ${cadence} node n1: node read failed`])
      assert.ok(!out.calls.some(u => u.includes('anthropic') || u.includes('set_node_report')))
    })
  }
}

// Without the latitude, the season's name may be the other hemisphere's, so its row proves nothing.
test('seasonal: a failed node read is an error even when a finished row was found', async () => {
  assert.deepEqual(counts((await cron('seasonal', null, [FINAL])).body), { generated: 0, cached: 0, quiet: 0, errors: 1 })
})

test('a finished row is cached, and a node that has since stopped listening is quiet', async () => {
  assert.deepEqual(counts((await cron('annual', null, [FINAL])).body), { generated: 0, cached: 1, quiet: 0, errors: 0 })
  const stopped = [{ id: 'n1', name: 'Creek', is_active: false }]
  assert.deepEqual(counts((await cron('annual', stopped, [])).body), { generated: 0, cached: 0, quiet: 1, errors: 0 })
})

test('a finished period whose save fails is an error, not generated', async () => {
  const active = [{ id: 'n1', name: 'Creek', is_active: true }]
  const heard = [{ species_name: 'American Robin', confidence: 0.9, detected_at: '2020-06-01T12:00:00Z' }]
  const model = { content: [{ type: 'text', text: 'A robin was here.' }] }
  const key = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'k'
  try {
    for (const [saveOk, expected] of [
      [true, { generated: 1, cached: 0, quiet: 0, errors: 0 }],
      [false, { generated: 0, cached: 0, quiet: 0, errors: 1 }],
    ]) {
      const out = await cron('annual', active, [], u =>
        u.includes('api.anthropic.com') ? { ok: true, body: model }
          : u.includes('/rpc/set_node_report') ? { ok: saveOk, body: null }
          : u.includes('/detections?') ? { ok: true, body: heard }
          : null)
      assert.deepEqual(counts(out.body), expected)
      assert.equal(out.warnings.some(w => w === 'report-cron annual node n1: report not saved'), !saveOk)
    }
  } finally {
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = key
  }
})
