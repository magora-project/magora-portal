// accessToken: the signed-in user's token for a request, or null.
// Run: node src/lib/accessToken.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { accessToken } from './accessToken.js'

const clientWith = getSession => ({ auth: { getSession } })

test('accessToken returns the session token', async () => {
  const client = clientWith(async () => ({ data: { session: { access_token: 'abc' } } }))
  assert.equal(await accessToken(client), 'abc')
})

test('accessToken is null without a session', async () => {
  const client = clientWith(async () => ({ data: { session: null } }))
  assert.equal(await accessToken(client), null)
})

test('accessToken is null when getSession rejects', async () => {
  const client = clientWith(async () => { throw new Error('expired') })
  assert.equal(await accessToken(client), null)
})
