// Request checks for the public endpoints (spec 2026-12-26 §3.1, §3.2 "Dates", §3.4).
// Run: node api/_lib/params.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { isUuid, isReportDate, parseCoord } from './params.js'

const ID = '3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b'
const CADENCES = ['daily', 'seasonal', 'annual']

test('isUuid accepts only a string holding a UUID', () => {
  assert.equal(isUuid(ID), true)
  assert.equal(isUuid(ID.toUpperCase()), true)
  for (const bad of ['', undefined, null, [ID], `${ID}&x=1`, 'n1']) {
    assert.equal(isUuid(bad), false, JSON.stringify(bad))
  }
})

test('isReportDate accepts no date or a real calendar date for every cadence', () => {
  for (const cadence of CADENCES) {
    assert.equal(isReportDate(cadence, undefined), true, cadence)
    assert.equal(isReportDate(cadence, '2026-12-26'), true, cadence)
    for (const bad of ['0099-01-01', '0999-12-31', '2026-02-30', '2026-13-01', '+002026-12-26', '2026-1-5', '', null, 20261226, ['2026-12-26']]) {
      assert.equal(isReportDate(cadence, bad), false, `${cadence} ${JSON.stringify(bad)}`)
    }
  }
})

test('isReportDate accepts a season key or a year key only for its own cadence', () => {
  for (const cadence of CADENCES) {
    assert.equal(isReportDate(cadence, '2026-winter'), cadence === 'seasonal', cadence)
    assert.equal(isReportDate(cadence, '2026'), cadence === 'annual', cadence)
    assert.equal(isReportDate(cadence, '2026-monsoon'), false, cadence)
    // Date.UTC reads the years 0 to 99 as 1900 to 1999.
    for (const old of ['0099', '0100', '0099-summer', '0100-winter']) {
      assert.equal(isReportDate(cadence, old), false, `${cadence} ${old}`)
    }
  }
})

test('parseCoord returns the number for a plain decimal string within the limit', () => {
  assert.equal(parseCoord('0', 90), 0)
  assert.equal(parseCoord('-105.27', 180), -105.27)
  assert.equal(parseCoord('90', 90), 90)
})

test('parseCoord returns null for anything else', () => {
  for (const bad of ['90.01', '', ' 1', '1e2', '0x10', 'NaN', '1&key=x', ['1', '2'], undefined, 1]) {
    assert.equal(parseCoord(bad, 90), null, JSON.stringify(bad))
  }
})

// The patterns coerce what they test, so only the string check keeps these out.
for (const [cadence, label, bad] of [
  ['annual', 'the number 2026', 2026],
  ['annual', "['2026']", ['2026']],
  ['seasonal', "['2026-winter']", ['2026-winter']],
]) {
  test(`isReportDate refuses ${label} for ${cadence}`, () => {
    assert.equal(isReportDate(cadence, bad), false)
  })
}

for (const [value, limit] of [['-90.01', 90], ['-181', 180]]) {
  test(`parseCoord refuses ${value} below -${limit}`, () => {
    assert.equal(parseCoord(value, limit), null)
  })
}
