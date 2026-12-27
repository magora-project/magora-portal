// profilePatch: a profile save sends the avatar only after an upload.
// Run: node src/lib/profilePatch.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { profilePatch } from './profilePatch.js'

const fields = { displayName: 'Ana', bio: 'Owls', homeRegion: 'Rockies' }

test('no uploaded path leaves the avatar out', () => {
  for (const path of [null, undefined, '']) {
    assert.deepEqual(Object.keys(profilePatch(fields, path)).sort(), ['bio', 'display_name', 'home_region'])
  }
})

test('an uploaded path is sent', () => {
  assert.deepEqual(profilePatch(fields, 'u1/avatar.png'), {
    display_name: 'Ana',
    bio: 'Owls',
    home_region: 'Rockies',
    avatar_path: 'u1/avatar.png',
  })
})

test('empty text fields are sent as null', () => {
  assert.deepEqual(profilePatch({ displayName: '', bio: '', homeRegion: '' }, null), {
    display_name: null,
    bio: null,
    home_region: null,
  })
})
