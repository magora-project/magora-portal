// postInsight: the /api/insight request shared by the feed's cards and the Listen preview.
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
    // Taken before the call, so a postInsight that changes the body cannot match itself.
    const expected = JSON.stringify(body)
    const f = fakeFetch()
    const text = await postInsight(body, { fetch: f.fetch })
    assert.equal(text, 'T')
    assert.equal(f.calls.length, 1)
    const { url, init } = f.calls[0]
    assert.equal(url, '/api/insight')
    assert.deepEqual(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: expected })
  }
})

test('a failed request rejects', async () => {
  const fetch = async () => { throw new Error('net') }
  await assert.rejects(postInsight(bodies()[0], { fetch }), /net/)
})

test('a non-OK response throws', async () => {
  const f = fakeFetch({ ok: false })
  await assert.rejects(postInsight(bodies()[0], { fetch: f.fetch }), /insight request failed/)
  assert.equal(f.jsonReads(), 0)
})

test('postInsight takes no Supabase client', () => {
  assert.equal(postInsight.length, 2)
  const src = fs.readFileSync(fileURLToPath(new URL('./insightClient.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(src, /supabase/i)
})

test('postInsight sends the access token it is given, and no header without one', async () => {
  const cases = [
    ['t', { 'Content-Type': 'application/json', Authorization: 'Bearer t' }],
    [null, { 'Content-Type': 'application/json' }],
  ]
  for (const [accessToken, headers] of cases) {
    const body = bodies()[1]
    const expected = JSON.stringify(body)
    const f = fakeFetch()
    await postInsight(body, { fetch: f.fetch, accessToken })
    const { url, init } = f.calls[0]
    assert.equal(url, '/api/insight')
    assert.deepEqual(init.headers, headers)
    assert.equal(init.body, expected)
  }
})

test('the insight requests that can need sign-in pass the session token', () => {
  // A Windows checkout has CRLF line endings.
  const read = path => fs.readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const withToken = /\{[^{}]*accessToken: await accessToken\(supabase\)[^{}]*\}\)/.source

  const hooks = read('./useEcosystemInsight.js')
  assert.equal(hooks.match(/postInsight\(/g).length, 2)
  for (const builder of ['mobileInsightBody\\(m\\)', 'sessionInsightBody\\(s\\)']) {
    assert.match(hooks, new RegExp(`postInsight\\(${builder}, ${withToken}`))
  }

  const modal = read('../components/ListenModal.jsx')
  assert.match(modal, new RegExp(`postInsight\\(buildSessionInsightPayload\\(\\{[\\s\\S]{0,300}?\\}\\), ${withToken}`))
  assert.doesNotMatch(modal, /fetch\(\s*['"`]\/api\/insight/)
  // A missing import would only show as the card's error state.
  for (const [source, dir] of [[hooks, './'], [modal, '../lib/']]) {
    for (const name of ['postInsight', 'accessToken', 'supabase']) {
      const file = { postInsight: 'insightClient' }[name] ?? name
      const imports = source.split('\n').filter(line => line.startsWith('import ') && line.endsWith(`from '${dir}${file}'`))
      assert.equal(imports.length, 1, `one import from ${dir}${file}`)
      assert.match(imports[0], new RegExp(`\\b${name}\\b`))
    }
  }

  // The server refuses a preview without either field. listenSession.js cannot be imported in Node.
  const payload = read('./listenSession.js').split('export function buildSessionInsightPayload(')[1]
  assert.match(payload, /^ {4}mobile: true,$/m)
  assert.match(payload, /^ {4}detected_at: new Date\(\)\.toISOString\(\),$/m)

  const textareas = modal.match(/<textarea[\s\S]*?\/>/g)
  assert.equal(textareas.length, 1)
  assert.match(textareas[0], /maxLength=\{1000\}/)
})
