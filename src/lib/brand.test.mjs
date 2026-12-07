// Brand switch (portal v4 plan, Task 11). Pure logic: read the brand from ?brand= or the cookie,
// apply it to <html data-brand>, persist an explicit choice, and pick the page component.
// Run: node src/lib/brand.test.mjs
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { BRANDS, COOKIE, explicitBrand, readBrand, applyBrand, pickPage, brandHref } from './brand.js'

const KEYS = ['document', 'location', 'history']
let saved
let replaced
let cookieWrites

function install(href) {
  const url = new URL(href)
  replaced = []
  cookieWrites = []
  const doc = { documentElement: { dataset: {} } }
  Object.defineProperty(doc, 'cookie', {
    get: () => '',
    set: (v) => {
      cookieWrites.push(v)
    },
  })
  globalThis.document = doc
  globalThis.location = { href: url.href, protocol: url.protocol }
  globalThis.history = { state: { s: 1 }, replaceState: (...a) => replaced.push(a) }
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k])
    else delete globalThis[k]
  }
})

test('constants', () => {
  assert.deepEqual(BRANDS, ['current', 'v4'])
  assert.equal(COOKIE, 'magora_brand')
})

test('param beats cookie', () => {
  assert.equal(readBrand({ search: '?brand=current', cookie: 'magora_brand=v4' }), 'current')
})

test('cookie applies with no param', () => {
  assert.equal(readBrand({ search: '', cookie: 'a=1; magora_brand=v4' }), 'v4')
})

test('invalid values are ignored', () => {
  assert.equal(readBrand({ search: '?brand=V4', cookie: '' }), 'current')
  assert.equal(readBrand({ search: '?brand=', cookie: '' }), 'current')
  assert.equal(readBrand({ search: '?brand=v5', cookie: '' }), 'current')
  assert.equal(readBrand({ search: '', cookie: 'magora_brand=x' }), 'current')
  assert.equal(explicitBrand('?brand=V4'), null)
  assert.equal(explicitBrand('?brand=v4'), 'v4')
  assert.equal(explicitBrand(''), null)
})

test('default is current', () => {
  assert.equal(readBrand({ search: '', cookie: '' }), 'current')
})

test('cookie name must match exactly', () => {
  assert.equal(readBrand({ search: '', cookie: 'xmagora_brand=v4' }), 'current')
  assert.equal(readBrand({ search: '', cookie: 'magora_brandx=v4' }), 'current')
})

test('explicit choice writes the cookie and strips the param', () => {
  install('https://x/node/1?brand=v4&tab=a#h')
  applyBrand('v4', { explicit: true })
  assert.equal(document.documentElement.dataset.brand, 'v4')
  assert.equal(cookieWrites.length, 1)
  for (const part of ['magora_brand=v4', 'Path=/', 'Max-Age=31536000', 'SameSite=Lax', 'Secure']) {
    assert.ok(cookieWrites[0].includes(part), `${part} in ${cookieWrites[0]}`)
  }
  assert.equal(replaced.length, 1)
  assert.deepEqual(replaced[0], [{ s: 1 }, '', '/node/1?tab=a#h'])
})

test('param alone strips to the bare path', () => {
  install('https://x/node/1?brand=v4')
  applyBrand('v4', { explicit: true })
  assert.equal(replaced[0][2], '/node/1')
})

test('http origin gets no Secure', () => {
  install('http://x/?brand=v4')
  applyBrand('v4', { explicit: true })
  assert.ok(!cookieWrites[0].includes('Secure'))
})

test('default writes no cookie and keeps the URL', () => {
  install('https://x/node/1?tab=a')
  applyBrand('current', { explicit: false })
  assert.equal(document.documentElement.dataset.brand, 'current')
  assert.equal(cookieWrites.length, 0)
  assert.equal(replaced.length, 0)
})

test('pickPage falls back to current', () => {
  const A = () => 'a'
  const B = () => 'b'
  assert.equal(pickPage('v4', A, undefined), A)
  assert.equal(pickPage('current', A, B), A)
  assert.equal(pickPage('v4', A, B), B)
})

test('brandHref keeps the path, other params and the hash', () => {
  assert.equal(brandHref('current', { pathname: '/node/1', search: '?tab=a', hash: '#h' }), '/node/1?tab=a&brand=current#h')
  assert.equal(brandHref('current', { pathname: '/node/1', search: '?brand=v4&tab=a', hash: '' }), '/node/1?brand=current&tab=a')
  assert.equal(brandHref('current', { pathname: '/', search: '', hash: '' }), '/?brand=current')
})
