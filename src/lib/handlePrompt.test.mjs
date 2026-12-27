// handlePrompt: the "claim a handle" prompt belongs to one user.
// Run: node src/lib/handlePrompt.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { requestPrompt, dismissPrompt, showsPrompt } from './handlePrompt.js'

test('a request from the current user opens their prompt', () => {
  assert.equal(requestPrompt(null, 'a', 'a'), 'a')
})

test('a request replaces one left by an earlier user', () => {
  assert.equal(requestPrompt('a', 'b', 'b'), 'b')
})

test('a late request from an earlier user changes nothing', () => {
  assert.equal(requestPrompt('b', 'a', 'b'), 'b')
  assert.equal(requestPrompt(null, 'a', 'b'), null)
  assert.equal(requestPrompt(null, 'a', null), null)
})

test('a dismissal closes only the prompt of the user it was shown to', () => {
  assert.equal(dismissPrompt('b', 'b'), null)
  assert.equal(dismissPrompt('b', 'a'), 'b')
  assert.equal(dismissPrompt(null, 'a'), null)
})

test('the prompt shows to its user once their profile is read and has no handle', () => {
  assert.equal(showsPrompt('a', 'a', { owner: 'a', value: null }), true)
  assert.equal(showsPrompt('a', 'a', { owner: 'a', value: { id: 'a', handle: null } }), true)
})

test('the prompt does not show to a user with a handle', () => {
  assert.equal(showsPrompt('a', 'a', { owner: 'a', value: { id: 'a', handle: 'ana' } }), false)
})

test('the prompt waits for this user\'s own profile', () => {
  assert.equal(showsPrompt('b', 'b', null), false)
  assert.equal(showsPrompt('b', 'b', { owner: 'a', value: null }), false)
})

test('the prompt does not show to another user, or to nobody', () => {
  assert.equal(showsPrompt('a', 'b', { owner: 'b', value: null }), false)
  assert.equal(showsPrompt(null, 'b', { owner: 'b', value: null }), false)
  assert.equal(showsPrompt(null, null, null), false)
})
