// postInsight: the one browser request to /api/insight, shared by the three insight call sites.
// Run: node src/lib/insightClient.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { postInsight } from './insightClient.js'
import { nodeInsightRequest } from './mapSections.js'
import { mobileInsightBody, sessionInsightBody } from './insightRequests.js'

const species = [{ common_name: 'Wren', confidence: 0.9 }]

function fakeFetch({ ok = true } = {}) {
  const calls = []
  let jsonReads = 0
  const fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok, json: async () => { jsonReads++; return { insight: 'T' } } }
  }
  return { fetch, calls, jsonReads: () => jsonReads }
}

const bodies = () => [
  nodeInsightRequest(
    { id: 'd1', raw_label: 'Wren_Troglodytes troglodytes', common_name: 'Wren', confidence: 0.8, is_dawn_chorus: false },
    { name: 'Node', habitat_type: 'forest' },
  ),
  mobileInsightBody({ id: 'm1', species, lat: 1, lon: 2, detected_at: 't', tz_offset: 60 }),
  sessionInsightBody({ id: 's1', species, lat: 1, lon: 2, started_at: 't', tz_offset: 60 }),
]

test('postInsight posts the body it is given', async () => {
  for (const body of bodies()) {
    const f = fakeFetch()
    const text = await postInsight(body, { fetch: f.fetch })
    assert.equal(text, 'T')
    assert.equal(f.calls.length, 1)
    const { url, init } = f.calls[0]
    assert.equal(url, '/api/insight')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers['Content-Type'], 'application/json')
    assert.equal(init.body, JSON.stringify(body))
  }
})

test('a non-OK response throws', async () => {
  const f = fakeFetch({ ok: false })
  await assert.rejects(postInsight(bodies()[0], { fetch: f.fetch }))
  assert.equal(f.jsonReads(), 0)
})

test('postInsight takes no Supabase client', () => {
  assert.equal(postInsight.length, 2)
  const src = fs.readFileSync(fileURLToPath(new URL('./insightClient.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(src, /supabase/i)
})
