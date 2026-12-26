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
