// The checks on a node registration's fields (spec 2026-12-27 §3.7). Control, separator and direction
// characters are written as escapes.
// Run: node api/_lib/registration.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseRegistration } from './registration.js'
import { HARDWARE_OPTIONS, HABITAT_OPTIONS, MAX_NAME_LENGTH, nameError } from '../../src/lib/nodeOptions.js'

const VALID = {
  name: 'Willow Creek', hardware_type: 'rpi-4', lat: 40.1, lon: -105.2,
  elevation_m: 6300, elevation_unit: 'ft', habitat_type: 'wetland', species_whitelist: ['American Robin'],
}
const without = field => Object.fromEntries(Object.entries(VALID).filter(([k]) => k !== field))
const show = input => JSON.stringify(input)?.slice(0, 200)

function accepts(input, field, expected) {
  const result = parseRegistration(input)
  assert.deepEqual(Object.keys(result), ['value'], `${show(input)} gave ${result.error}`)
  assert.deepEqual(result.value[field], expected, show(input))
}
function refuses(input, field) {
  const result = parseRegistration(input)
  assert.deepEqual(Object.keys(result), ['error'], `accepted ${field}: ${show(input?.[field])}`)
  assert.ok(result.error.startsWith(`${field} `), `the error names the field: ${result.error}`)
}
const acceptsValue = (field, value, expected = value, rest = {}) =>
  accepts({ ...VALID, ...rest, [field]: value }, field, expected)
const refusesValue = (field, value, rest = {}) => refuses({ ...VALID, ...rest, [field]: value }, field)

test('only the eight fields are returned', () => {
  assert.deepEqual(parseRegistration({ ...VALID, owner_id: 'someone-else', extra: 1 }), { value: VALID })
})

test('what the wizard sends with no elevation and no species list is accepted', () => {
  const { value } = parseRegistration({ ...without('species_whitelist'), elevation_m: null })
  assert.deepEqual(value, { ...VALID, elevation_m: null, species_whitelist: undefined })
})

test('names accepted', () => {
  for (const name of [
    'a', 'a'.repeat(60), 'باغ پرندگان', '森の音', 'Nest 🐦', '🐦'.repeat(60),
    'Cafe\u0301', '\u{1F469}\u200D\u{1F33E} farm', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0646\u0645', "O'Brien <&>",
  ]) acceptsValue('name', name)
  acceptsValue('name', '  Willow Creek  ', 'Willow Creek')
  acceptsValue('name', ` ${'a'.repeat(60)} `, 'a'.repeat(60))
  // Trimming comes first, so whitespace control characters at an end are removed, not refused.
  acceptsValue('name', '\tWillow Creek\r\n', 'Willow Creek')
})

test('names refused', () => {
  for (const name of [
    '', '   ', '\n', 'a'.repeat(61), '🐦'.repeat(61), 'a\u0000b', 'a\nb', 'a\u2028b', 'a\u202Eb', 'a\u2066b', 'a\uD83D', '\uDC26b',
    7, ['a'], null, { trim: 1 },
  ]) refusesValue('name', name)
  refuses(without('name'), 'name')
})

test('every control, separator and direction character is refused in a name', () => {
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const refused = [
    ...range(0x00, 0x1F), ...range(0x7F, 0x9F), 0x2028, 0x2029,
    0x061C, 0x200E, 0x200F, ...range(0x202A, 0x202E), ...range(0x2066, 0x2069),
  ]
  for (const code of refused) refusesValue('name', `a${String.fromCodePoint(code)}b`)
  // The neighbours of each range are ordinary characters.
  for (const code of [0x20, 0x7E, 0xA0, 0x061B, 0x200C, 0x200D, 0x2010, 0x2027, 0x202F, 0x2065, 0x206A]) {
    acceptsValue('name', `a${String.fromCodePoint(code)}b`)
  }
})

test('coordinates', () => {
  for (const [field, limit] of [['lat', 90], ['lon', 180]]) {
    for (const value of [limit, -limit, 0]) acceptsValue(field, value)
    for (const value of [limit + 0.01, -limit - 0.01, '40', null, NaN, Infinity, -Infinity, [40], true]) {
      refusesValue(field, value)
    }
    refuses(without(field), field)
  }
})

test('hardware_type and habitat_type are values the wizard offers', () => {
  assert.equal(HARDWARE_OPTIONS.length, 4)
  assert.equal(HABITAT_OPTIONS.length, 9)
  for (const { id } of HARDWARE_OPTIONS) acceptsValue('hardware_type', id)
  for (const habitat of HABITAT_OPTIONS) acceptsValue('habitat_type', habitat)
  for (const value of ['pi', 'constructor', '', null, ['rpi-4']]) refusesValue('hardware_type', value)
  for (const value of ['riparian', 'constructor', 'length', '0', null, ['wetland']]) refusesValue('habitat_type', value)
  refuses(without('hardware_type'), 'hardware_type')
  refuses(without('habitat_type'), 'habitat_type')
})

test('elevation_unit', () => {
  for (const value of ['ft', 'm']) acceptsValue('elevation_unit', value)
  accepts(without('elevation_unit'), 'elevation_unit', undefined)
  for (const value of ['km', null, '', ['ft']]) refusesValue('elevation_unit', value)
})

test('elevation_m is within the range of its unit', () => {
  accepts(without('elevation_m'), 'elevation_m', undefined)
  for (const [unit, low, high] of [['ft', -1500, 30000], [undefined, -1500, 30000], ['m', -500, 9000]]) {
    const rest = { elevation_unit: unit }
    for (const value of [low, high, 0, null]) acceptsValue('elevation_m', value, value, rest)
    for (const value of [low - 1, high + 1, '6300', NaN, Infinity, [1]]) refusesValue('elevation_m', value, rest)
  }
})

test('species_whitelist', () => {
  accepts(without('species_whitelist'), 'species_whitelist', undefined)
  for (const value of [null, [], Array(2000).fill('Robin'), ['a'.repeat(100)], ['a']]) {
    acceptsValue('species_whitelist', value)
  }
  for (const value of [
    Array(2001).fill('Robin'), ['a'.repeat(101)], ['Robin', ''], [1], ['Robin', null], 'Robin', { length: 0 }, ['a\u0000'], ['a\uD83D'],
  ]) refusesValue('species_whitelist', value)
})

test('the wizard offers the shared lists and limits the name', () => {
  const page = readFileSync(new URL('../../src/pages/RegisterNode.jsx', import.meta.url), 'utf8')
  assert.match(page, /^import \{ HARDWARE_OPTIONS, HABITAT_OPTIONS, MAX_NAME_LENGTH, nameError \} from '\.\.\/lib\/nodeOptions'$/m)
  // Run the input's own expression: maxLength would count an emoji as two and stop at 30.
  const limit = page.match(/update\('nodeName', (.+)\)\} \/>/)[1]
  const typed = new Function('e', 'MAX_NAME_LENGTH', `return ${limit}`)
  for (const char of ['a', '\u{1F426}']) {
    assert.equal(typed({ target: { value: char.repeat(60) } }, MAX_NAME_LENGTH), char.repeat(60))
    assert.equal(typed({ target: { value: char.repeat(61) } }, MAX_NAME_LENGTH), char.repeat(60))
  }
  assert.equal(MAX_NAME_LENGTH, 60)
})

// The name can only be edited on step 1, so a name the server refuses must not get past it.
test('the wizard stops on a name the server would refuse', () => {
  const page = readFileSync(new URL('../../src/pages/RegisterNode.jsx', import.meta.url), 'utf8')
  const handlers = page.match(/onClick=\{\(\) => [^\n]*setStep\(2\)\}/g)
  assert.equal(handlers?.length, 1, 'one way to step 2')
  const onContinue = new Function('form', 'nameError', 'setStep', handlers[0].slice('onClick={() => '.length, -1))
  for (const [nodeName, goesOn] of [
    ['', false], ['   ', false], ['a\u202Eb', false], ['a\u0000b', false], ['Willow Creek', true], ['  森の音 ', true],
  ]) {
    let step = 1
    onContinue({ nodeName }, nameError, next => { step = next })
    assert.equal(step, goesOn ? 2 : 1, JSON.stringify(nodeName))
    assert.equal('error' in parseRegistration({ ...VALID, name: nodeName }), !goesOn)
  }
})

test('a body that is not an object is refused, not thrown', () => {
  for (const body of [undefined, null, 'x', [], 7]) {
    assert.deepEqual(parseRegistration(body), { error: 'The request body must be a JSON object' })
  }
})
