// Shared iNaturalist nearby query + the bounded prompt block built from it.
// Run: node --test api/_insight/nearby.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import handler from '../inat-nearby.js'
import { fetchSpeciesCounts, nearbyPromptBlock } from './nearby.mjs'

function withFetch(impl, fn) {
  const real = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url, opts) => { urls.push(String(url)); return impl(url, opts) }
  return Promise.resolve(fn(urls)).finally(() => { globalThis.fetch = real })
}

function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: undefined }
  res.setHeader = (k, v) => { res.headers[k] = v }
  res.status = c => { res.statusCode = c; return res }
  res.json = b => { res.body = b; return res }
  return res
}

const ONE = {
  total_results: 1,
  results: [{
    count: 7,
    taxon: {
      id: 123, name: 'Turdus migratorius', preferred_common_name: 'American Robin',
      iconic_taxon_name: 'Aves', rank: 'species',
      default_photo: { square_url: 'https://p/sq.jpg', attribution: '(c) someone' },
    },
  }],
}
const ok = body => async () => ({ ok: true, status: 200, json: async () => body })

test('the handler response is unchanged', () =>
  withFetch(ok(ONE), async urls => {
    const res = fakeRes()
    await handler({ method: 'GET', query: { lat: '47.60621', lon: '-122.33207' } }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(Object.keys(res.body).sort(),
      ['attribution', 'groups', 'location', 'returned', 'source', 'taxa', 'total_species'])
    assert.equal(res.headers['Cache-Control'], 's-maxage=86400, stale-while-revalidate=604800')
    assert.deepEqual(res.body.location, { lat: '47.606', lon: '-122.332', radius_km: 5 })
    assert.equal(res.body.total_species, 1)
    assert.equal(res.body.returned, 1)
    assert.deepEqual(res.body.taxa[0], {
      id: 123, name: 'Turdus migratorius', common: 'American Robin', iconic: 'Aves', rank: 'species',
      count: 7, threatened: false, photo: 'https://p/sq.jpg', photo_attribution: '(c) someone', wikipedia: null,
    })
    assert.equal(res.body.groups.Aves.length, 1)
    assert.equal(urls[0],
      'https://api.inaturalist.org/v1/observations/species_counts' +
      '?lat=47.606&lng=-122.332&radius=5&quality_grade=research&captive=false&per_page=200')
  }))

test('an iNat failure is a 502', () =>
  withFetch(async () => ({ ok: false, status: 503 }), async () => {
    const r = await fetchSpeciesCounts(47.6, -122.3)
    assert.equal(r.ok, false)
    assert.equal(r.status, 502)
    assert.equal(r.error, 'iNaturalist error: 503')
    const res = fakeRes()
    await handler({ method: 'GET', query: { lat: '47.6', lon: '-122.3' } }, res)
    assert.equal(res.statusCode, 502)
    assert.equal(res.headers['Cache-Control'], undefined)
  }))

test('a thrown fetch is a 500', () =>
  withFetch(async () => { throw new Error('boom') }, async () => {
    const r = await fetchSpeciesCounts(47.6, -122.3)
    assert.deepEqual(r, { ok: false, status: 500, error: 'boom' })
  }))

test('taxon names are capped at 80 characters', () => {
  const block = nearbyPromptBlock({
    location: { radius_km: 5 }, total_species: 3,
    groups: { ['x'.repeat(200)]: [{}] },
    taxa: [
      { common: 'c'.repeat(200), name: 'n'.repeat(200), iconic: 'Aves' },
      { common: null, name: 'Short', iconic: 'Aves' },
    ],
  })
  assert.equal(block.top[0].common.length, 80)
  assert.equal(block.top[0].name.length, 80)
  assert.equal(block.top[1].common, null)
  assert.equal(block.groups[0].label.length, 80)
  assert.equal(block.radius_km, 5)
  assert.equal(block.total_species, 3)
  assert.deepEqual(nearbyPromptBlock({}).top, [])
})

test('the prompt block keeps at most 20 taxa', () => {
  const taxa = Array.from({ length: 50 }, (_, i) => ({ common: `c${i}`, name: `n${i}`, iconic: 'Aves' }))
  assert.equal(nearbyPromptBlock({ taxa, groups: {} }).top.length, 20)
})
