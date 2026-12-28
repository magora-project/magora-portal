// listenerLoad: the profile read for the current user, newest read only.
// Run: node src/lib/listenerLoad.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { setImmediate as tick } from 'node:timers/promises'
import { ownedValue } from './followState.js'
import { createListenerLoader } from './listenerLoad.js'

const A = { id: 'a' }
const A2 = { id: 'a', display_name: 'new' }
const B = { id: 'b' }

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function resolveAndSettle(d, value) { d.resolve(value); await tick() }
async function rejectAndSettle(d, error) { d.reject(error); await tick() }

// A loader whose reads are answered by hand: queue[n] is the nth read. Set h.throws to make the
// next reads throw before returning a promise.
function harness() {
  const h = { reads: [], queue: [], state: null, applies: 0, throws: false }
  const read = userId => {
    h.reads.push(userId)
    if (h.throws) throw new Error('sync')
    const d = deferred()
    h.queue.push(d)
    return d.promise
  }
  h.loader = createListenerLoader(read, next => { h.state = next; h.applies++ })
  h.shown = id => ownedValue(h.state, id, null)
  return h
}

// A harness whose user 'a' has the profile A applied.
async function withA() {
  const h = harness()
  h.loader.setUser('a')
  await resolveAndSettle(h.queue[0], A)
  return h
}

function watch(promise) {
  const w = { resolved: false }
  promise.then(() => { w.resolved = true })
  return w
}

test('setUser reads at once and applies the profile with its owner', async () => {
  const h = harness()
  h.loader.setUser('a')
  assert.deepEqual(h.reads, ['a'])
  await resolveAndSettle(h.queue[0], A)
  assert.deepEqual(h.state, { owner: 'a', value: A })
})

test('sign-out while a read is pending drops the late result', async () => {
  const h = harness()
  h.loader.setUser('a')
  h.loader.setUser(null)
  await resolveAndSettle(h.queue[0], A)
  assert.equal(h.applies, 0)
  assert.deepEqual(h.reads, ['a'])
})

test('A to B with A finishing last keeps B', async () => {
  const h = harness()
  h.loader.setUser('a')
  h.loader.setUser('b')
  await resolveAndSettle(h.queue[1], B)
  await resolveAndSettle(h.queue[0], A)
  assert.deepEqual(h.state, { owner: 'b', value: B })
})

test('A to B with A finishing first shows nothing until B arrives', async () => {
  const h = harness()
  h.loader.setUser('a')
  h.loader.setUser('b')
  await resolveAndSettle(h.queue[0], A)
  assert.equal(h.applies, 0)
  assert.equal(h.shown('b'), null)
  await resolveAndSettle(h.queue[1], B)
  assert.equal(h.shown('b'), B)
})

test('a direct switch hides the old profile at once', async () => {
  const h = await withA()
  h.loader.setUser('b')
  assert.equal(h.shown('b'), null)
  assert.equal(h.shown(null), null)
})

test('the same user keeps the profile during a re-read', async () => {
  const h = await withA()
  h.loader.setUser('a')
  await tick()
  assert.deepEqual(h.reads, ['a', 'a'])
  assert.equal(h.shown('a'), A)
  await resolveAndSettle(h.queue[1], A2)
  assert.equal(h.shown('a'), A2)
})

test('the newest read for one user wins', async () => {
  const h = harness()
  h.loader.setUser('a')
  h.loader.refresh()
  await resolveAndSettle(h.queue[1], A2)
  await resolveAndSettle(h.queue[0], A)
  assert.equal(h.shown('a'), A2)
  assert.equal(h.applies, 1)
})

test('refresh after a switch reads the new user', async () => {
  const h = harness()
  h.loader.setUser('a')
  const { refresh } = h.loader
  h.loader.setUser('b')
  refresh()
  assert.deepEqual(h.reads, ['a', 'b', 'b'])
  await resolveAndSettle(h.queue[2], B)
  assert.equal(h.shown('b'), B)
})

test('refresh resolves after its profile is applied', async () => {
  const h = await withA()
  const p = h.loader.refresh()
  const w = watch(p)
  let seen = null
  p.then(() => { seen = h.shown('a') })
  await tick()
  assert.equal(w.resolved, false)
  await resolveAndSettle(h.queue[1], A2)
  assert.equal(w.resolved, true)
  assert.equal(seen, A2)
})

test('refresh resolves when it is cancelled', async () => {
  const cancels = {
    'a second refresh': loader => { loader.refresh() },
    'a switch': loader => { loader.setUser('b') },
    'a sign-out': loader => { loader.setUser(null) },
  }
  for (const [name, cancel] of Object.entries(cancels)) {
    const h = harness()
    h.loader.setUser('a')
    const w = watch(h.loader.refresh())
    await tick()
    assert.equal(w.resolved, false, name)
    cancel(h.loader)
    await tick()
    assert.equal(w.resolved, true, name)
  }
})

test('refresh with no user reads nothing', async () => {
  const fresh = harness()
  const first = watch(fresh.loader.refresh())
  await tick()
  assert.equal(first.resolved, true)
  assert.deepEqual(fresh.reads, [])
  assert.equal(fresh.applies, 0)

  const h = await withA()
  h.loader.setUser(null)
  const second = watch(h.loader.refresh())
  await tick()
  assert.equal(second.resolved, true)
  assert.deepEqual(h.reads, ['a'])
  assert.equal(h.applies, 1)
})

test('a failed read applies null and refresh resolves', async t => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const rejected = await withA()
  const pending = rejected.loader.refresh()
  await rejectAndSettle(rejected.queue[1], new Error('net'))
  await pending
  assert.deepEqual(rejected.state, { owner: 'a', value: null })

  const thrown = await withA()
  thrown.throws = true
  await thrown.loader.refresh()
  assert.deepEqual(thrown.state, { owner: 'a', value: null })

  const late = harness()
  late.loader.setUser('a')
  late.loader.setUser(null)
  await rejectAndSettle(late.queue[0], new Error('late'))
  assert.equal(late.applies, 0)

  assert.deepEqual(unhandled, [])
})

test('isCurrent is true only for the user last set', () => {
  const h = harness()
  h.loader.setUser('a')
  assert.equal(h.loader.isCurrent('a'), true)
  assert.equal(h.loader.isCurrent('b'), false)
  h.loader.setUser('b')
  assert.equal(h.loader.isCurrent('a'), false)
  assert.equal(h.loader.isCurrent('b'), true)
})

test('isCurrent is false for null', () => {
  const h = harness()
  assert.equal(h.loader.isCurrent(null), false)
  h.loader.setUser('a')
  h.loader.setUser(null)
  assert.equal(h.loader.isCurrent(null), false)
  assert.equal(h.loader.isCurrent('a'), false)
})

test('isCurrent stays true when the same user is set again', () => {
  const h = harness()
  h.loader.setUser('a')
  h.loader.setUser('a')
  assert.equal(h.loader.isCurrent('a'), true)
})

test('code after a cancelled refresh sees the new user as current', async () => {
  for (const next of ['b', null]) {
    const h = harness()
    h.loader.setUser('a')
    let seen = null
    h.loader.refresh().then(() => {
      seen = { a: h.loader.isCurrent('a'), b: h.loader.isCurrent('b') }
    })
    h.loader.setUser(next)
    await tick()
    assert.deepEqual(seen, { a: false, b: next === 'b' }, `next: ${next}`)
  }
})
