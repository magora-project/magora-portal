// The state the node page shows for an on-demand report.
// Run: node --test src/lib/reportState.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { reportState } from './report.js'

const REPORT = { narrative: 'A robin was here.', payload: { period_key: '2026-12-26' }, saved: true }

test('a stored report is ready, with the period key its link needs', () => {
  assert.deepEqual(reportState(REPORT), {
    status: 'ready', text: 'A robin was here.', payload: REPORT.payload, periodKey: '2026-12-26',
  })
})

test('an unsaved report is shown without a period key, so the page offers no link', () => {
  const state = reportState({ ...REPORT, saved: false })
  assert.equal(state.status, 'ready')
  assert.equal(state.text, 'A robin was here.')
  assert.equal(state.periodKey, null)
})

test('no report, or one with no text, is the quiet state', () => {
  for (const report of [null, undefined, { ...REPORT, narrative: null }]) {
    assert.deepEqual(reportState(report), { status: 'empty' })
  }
})
