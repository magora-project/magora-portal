// relativeTime, shared by MobileDetectionCard and the v4 Listen row (PR #146, Codex P2).

import test from 'node:test'
import assert from 'node:assert/strict'
import { relativeTime } from './relativeTime.js'

const now = Date.parse('2026-12-26T12:00:00Z')
const ago = mins => new Date(now - mins * 60000).toISOString()

test('relativeTime buckets', () => {
  assert.equal(relativeTime(ago(0), now), 'just now')
  assert.equal(relativeTime(ago(0.4), now), 'just now')
  assert.equal(relativeTime(ago(5), now), '5 min ago')
  assert.equal(relativeTime(ago(59), now), '59 min ago')
  assert.equal(relativeTime(ago(120), now), '2h ago')
  assert.equal(relativeTime(ago(60 * 48), now), '2d ago')
})

test('relativeTime of a future time is just now', () => {
  assert.equal(relativeTime(ago(-30), now), 'just now')
})

test('relativeTime does not depend on the offset the time is written in', () => {
  assert.equal(relativeTime('2026-12-26T10:00:00Z', now), '2h ago')
  assert.equal(relativeTime('2026-12-26T19:00:00+09:00', now), '2h ago')
  assert.equal(relativeTime('2026-12-26T04:00:00-06:00', now), '2h ago')
})
