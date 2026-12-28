// followState: follow loads that are cancellable and labelled with the viewer they were read for.
// Run: node src/lib/followState.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { setImmediate as tick } from 'node:timers/promises'
import {
  startOwnedLoad, ownedValue, createFollowReads, loadFollowedNodeIds, loadFollowedHandles, loadIsFollowing,
} from './followState.js'

const NONE = []

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function resolveAndSettle(d, value) { d.resolve(value); await tick() }
async function rejectAndSettle(d, error) { d.reject(error); await tick() }

// Each table answers its queries from its own queue; a queued promise is answered by hand.
function fakeClient(results) {
  const calls = []
  const from = table => {
    const builder = {
      then(onFulfilled, onRejected) {
        return Promise.resolve(results[table].shift()).then(onFulfilled, onRejected)
      },
    }
    for (const method of ['select', 'eq', 'in', 'maybeSingle']) {
      builder[method] = (...args) => { calls.push([table, method, ...args]); return builder }
    }
    return builder
  }
  return { from, calls }
}

function recorder(initial = null) {
  const r = { state: initial, applies: 0 }
  r.apply = next => { r.state = next; r.applies++ }
  return r
}

test('a finished load is applied with its owner', async () => {
  const d = deferred()
  const r = recorder()
  startOwnedLoad('a', () => d.promise, r.apply)
  await resolveAndSettle(d, ['n1'])
  assert.deepEqual(r.state, { owner: 'a', value: ['n1'] })
})

test('a null owner loads nothing', async () => {
  let loads = 0
  const r = recorder()
  const cancel = startOwnedLoad(null, async () => { loads++; return [] }, r.apply)
  await tick()
  assert.equal(loads, 0)
  assert.equal(r.applies, 0)
  assert.doesNotThrow(cancel)
})

test('a load starts at once and is told when it is cancelled', () => {
  let isCurrent = null
  const cancel = startOwnedLoad('a', fn => { isCurrent = fn; return deferred().promise }, () => {})
  assert.equal(isCurrent(), true)
  cancel()
  assert.equal(isCurrent(), false)
})

test('sign-out while a load is pending drops the late result', async () => {
  const d = deferred()
  const r = recorder()
  const cancel = startOwnedLoad('a', () => d.promise, r.apply)
  cancel()
  await resolveAndSettle(d, ['na'])
  assert.equal(r.applies, 0)
})

test('A to B with A finishing last keeps B', async () => {
  const a = deferred()
  const b = deferred()
  const r = recorder()
  const cancelA = startOwnedLoad('a', () => a.promise, r.apply)
  cancelA()
  startOwnedLoad('b', () => b.promise, r.apply)
  await resolveAndSettle(b, ['nb'])
  await resolveAndSettle(a, ['na'])
  assert.deepEqual(r.state, { owner: 'b', value: ['nb'] })
})

test("a switch hides the old owner's value at once", () => {
  const state = { owner: 'a', value: ['na'] }
  assert.equal(ownedValue(state, 'b', NONE), NONE)
  assert.equal(ownedValue(state, null, NONE), NONE)
})

test('the same owner keeps its value during a reload', async () => {
  const d = deferred()
  const r = recorder({ owner: 'a', value: ['old'] })
  startOwnedLoad('a', () => d.promise, r.apply)
  await tick()
  assert.deepEqual(ownedValue(r.state, 'a', NONE), ['old'])
  await resolveAndSettle(d, ['new'])
  assert.deepEqual(ownedValue(r.state, 'a', NONE), ['new'])
})

test('ownedValue returns a loaded false and falls back on null', () => {
  assert.equal(ownedValue({ owner: 'a', value: false }, 'a', true), false)
  assert.equal(ownedValue({ owner: 'a', value: null }, 'a', NONE), NONE)
  assert.equal(ownedValue(null, 'a', NONE), NONE)
})

test('a failed load applies null, and nothing after cancel', async t => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const d = deferred()
  const rejected = recorder()
  startOwnedLoad('a', () => d.promise, rejected.apply)
  await rejectAndSettle(d, new Error('net'))
  assert.deepEqual(rejected.state, { owner: 'a', value: null })

  const thrown = recorder()
  startOwnedLoad('a', () => { throw new Error('sync') }, thrown.apply)
  await tick()
  assert.deepEqual(thrown.state, { owner: 'a', value: null })

  const late = deferred()
  const cancelled = recorder()
  const cancel = startOwnedLoad('a', () => late.promise, cancelled.apply)
  cancel()
  await rejectAndSettle(late, new Error('late'))
  assert.equal(cancelled.applies, 0)

  assert.deepEqual(unhandled, [])
})

test('loadFollowedNodeIds', async () => {
  const client = fakeClient({ journal_follows: [{ data: [{ node_id: 'n1' }, { node_id: 'n2' }] }] })
  assert.deepEqual(await loadFollowedNodeIds(client), ['n1', 'n2'])
  assert.deepEqual(client.calls, [['journal_follows', 'select', 'node_id']])

  for (const result of [{ data: [] }, { data: null, error: {} }]) {
    assert.deepEqual(await loadFollowedNodeIds(fakeClient({ journal_follows: [result] })), [])
  }
})

test('loadFollowedHandles', async () => {
  const follows = { data: [{ followed_id: 'u1' }, { followed_id: 'u2' }] }
  const listeners = { data: [{ handle: 'ana' }, { handle: null }] }
  const client = fakeClient({ listener_follows: [follows], listeners: [listeners] })
  assert.deepEqual(await loadFollowedHandles(client, () => true), ['ana'])
  assert.deepEqual(client.calls, [
    ['listener_follows', 'select', 'followed_id'],
    ['listeners', 'select', 'handle'],
    ['listeners', 'in', 'id', ['u1', 'u2']],
  ])

  const error = { data: null, error: {} }
  const firstFails = fakeClient({ listener_follows: [error], listeners: [listeners] })
  assert.deepEqual(await loadFollowedHandles(firstFails, () => true), [])
  const secondFails = fakeClient({ listener_follows: [follows], listeners: [error] })
  assert.deepEqual(await loadFollowedHandles(secondFails, () => true), [])
})

test('loadFollowedHandles sends no second query without ids or after cancel', async () => {
  const listeners = { data: [{ handle: 'ana' }] }
  const empty = fakeClient({ listener_follows: [{ data: [] }], listeners: [listeners] })
  assert.deepEqual(await loadFollowedHandles(empty, () => true), [])
  assert.ok(empty.calls.every(([table]) => table !== 'listeners'))

  const first = deferred()
  const client = fakeClient({ listener_follows: [first.promise], listeners: [listeners] })
  let current = true
  const loading = loadFollowedHandles(client, () => current)
  await tick()
  current = false
  first.resolve({ data: [{ followed_id: 'u1' }, { followed_id: 'u2' }] })
  assert.deepEqual(await loading, [])
  assert.ok(client.calls.every(([table]) => table !== 'listeners'))
})

test('loadIsFollowing', async () => {
  const client = fakeClient({ listener_follows: [{ data: { followed_id: 'p' } }] })
  assert.equal(await loadIsFollowing(client, 'p', 'u'), true)
  assert.deepEqual(client.calls, [
    ['listener_follows', 'select', 'followed_id'],
    ['listener_follows', 'eq', 'followed_id', 'p'],
    ['listener_follows', 'eq', 'user_id', 'u'],
    ['listener_follows', 'maybeSingle'],
  ])

  for (const result of [{ data: null }, { data: null, error: {} }]) {
    assert.equal(await loadIsFollowing(fakeClient({ listener_follows: [result] }), 'p', 'u'), false)
  }
})

test('a read that finishes after settle changes nothing', async () => {
  for (const clicked of [true, false]) {
    const d = deferred()
    const r = recorder()
    const reads = createFollowReads(r.apply)
    reads.read('v:p', () => d.promise)
    reads.settle('v:p', clicked)
    await resolveAndSettle(d, !clicked)
    assert.deepEqual(r.state, { owner: 'v:p', value: clicked })
    assert.equal(r.applies, 1)
  }
})

test('a late rejection after settle changes nothing', async () => {
  const d = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.read('v:p', () => d.promise)
  reads.settle('v:p', true)
  await rejectAndSettle(d, new Error('late'))
  assert.deepEqual(r.state, { owner: 'v:p', value: true })
  assert.equal(r.applies, 1)
})

test('a read started after settle applies', async () => {
  const d = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.settle('v:p', true)
  reads.read('v:p', () => d.promise)
  await resolveAndSettle(d, false)
  assert.deepEqual(r.state, { owner: 'v:p', value: false })
})

test('a pending read applies when nothing settles', async () => {
  const d = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.read('v:p', () => d.promise)
  await resolveAndSettle(d, true)
  assert.deepEqual(r.state, { owner: 'v:p', value: true })
})

test('a second read drops the first, whose cancel leaves the second alone', async () => {
  const first = deferred()
  const second = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  const cancelFirst = reads.read('v:p', () => first.promise)
  reads.read('v:q', () => second.promise)
  cancelFirst()
  await resolveAndSettle(first, true)
  assert.equal(r.applies, 0)
  await resolveAndSettle(second, true)
  assert.deepEqual(r.state, { owner: 'v:q', value: true })
})

test('a second read drops the first without its cancel being called', async () => {
  const first = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.read('v:p', () => first.promise)
  reads.read('v:p', () => deferred().promise)
  await resolveAndSettle(first, true)
  assert.equal(r.applies, 0)
})

test('the cancel that read returns drops that read', async () => {
  const d = deferred()
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.read('v:p', () => d.promise)()
  await resolveAndSettle(d, true)
  assert.equal(r.applies, 0)
})

test('a null owner reads nothing and drops the pending read', async () => {
  const d = deferred()
  let loads = 0
  const r = recorder()
  const reads = createFollowReads(r.apply)
  reads.read('v:p', () => d.promise)
  reads.read(null, async () => { loads++; return true })
  await resolveAndSettle(d, true)
  assert.equal(loads, 0)
  assert.equal(r.applies, 0)
})
