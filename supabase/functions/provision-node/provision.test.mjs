// provision-node's registration steps against a fake service-role client that records the order of
// calls (spec 2026-12-27-node-registration-guardrails-design.md §3.6). No network, no database.
// Run: node supabase/functions/provision-node/provision.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { CALL_TIMEOUT_MS, provisionNode } from './provision.js'

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const FIELDS = {
  name: 'Willow Creek', hardware_type: 'rpi-4', lat: 40.1, lon: -105.2, elevation_m: 6300,
  elevation_unit: 'ft', habitat_type: 'wetland', species_whitelist: ['American Robin'], owner_id: OWNER_ID,
}

const CHECK = 'rpc node_registration_refusal'
const CREATE = 'createUser'
const REGISTER = 'rpc register_node'
const DELETE = 'deleteUser'
const CANCEL = 'rpc cancel_node_registration'

const CANT_REGISTER = "This account can't register nodes. Get in touch with Magora."
const REFUSALS = {
  node_identity: { status: 403, error: CANT_REGISTER },
  account_hidden_node: { status: 403, error: CANT_REGISTER },
  account_limit: { status: 429, error: "Registration limit reached (5 nodes in 7 days). Get in touch if you're building more." },
  daily_limit: { status: 429, error: 'Magora has reached its limit for new nodes today. Please try again tomorrow.' },
}
// Not codes: a new one, two names every object inherits, an empty one, and answers that are not text.
// ['account_limit'] turns into the key 'account_limit' if it is looked up without a type check.
const UNKNOWN_ANSWERS = ['something_new', 'constructor', 'toString', '__proto__', '', undefined, false, 0, {}, ['account_limit']]
const FAILED = { error: 'Provisioning failed' }

const ANSWERS = {
  [CHECK]: () => ({ data: null, error: null, status: 200 }),
  [CREATE]: () => ({ data: { user: { id: NODE_ID } }, error: null }),
  [REGISTER]: () => ({ data: null, error: null, status: 200 }),
  [DELETE]: () => ({ data: { user: null }, error: null }),
  [CANCEL]: () => ({ data: null, error: null, status: 204 }),
}

// An error that repeats the credentials in every property, so that logging any of it whole is caught.
function leakyError(step, creds) {
  const secret = `${creds.email} ${creds.password}`
  return Object.assign(new Error(`${step} broke for ${secret}`, { cause: { secret } }), {
    code: 'XX000', details: secret, hint: secret,
  })
}
// Every way a call can fail to answer.
const FAILURES = {
  'returns an error': (step, creds) => ({ data: null, error: leakyError(step, creds) }),
  'rejects': (step, creds) => Promise.reject(leakyError(step, creds)),
  'throws': (step, creds) => { throw leakyError(step, creds) },
}

// Runs provisionNode. `answers` replaces what a call does: { [call name]: (creds) => answer }.
// Every run also checks that neither the credentials nor the request reached the log or an error body.
// `events` holds each call's start and, once it has answered, its end.
async function run({ fields = FIELDS, answers = {}, timeoutMs } = {}) {
  const calls = []
  const events = []
  const logs = []
  const creds = {} // filled in when createUser is called
  const answer = (name, args) => {
    calls.push({ name, args })
    events.push(`${name} starts`)
    const ends = () => { events.push(`${name} ends`) }
    const reply = Promise.resolve((answers[name] ?? ANSWERS[name])(creds))
    reply.then(ends, ends)
    return reply
  }
  const admin = {
    rpc: (fn, args) => answer(`rpc ${fn}`, args),
    auth: {
      admin: {
        createUser: (attrs) => {
          creds.email = attrs.email
          creds.password = attrs.password
          return answer(CREATE, attrs)
        },
        deleteUser: (...args) => answer(DELETE, args),
      },
    },
  }
  const result = await provisionNode({ admin, fields, log: (...entry) => logs.push(entry), ...(timeoutMs && { timeoutMs }) })
  // showHidden reaches an Error's own message and stack, which JSON.stringify would skip.
  const logged = logs.map((entry) => inspect(entry, { depth: Infinity, showHidden: true, maxStringLength: Infinity }))
  const visible = [...logged, ...(result.status === 200 ? [] : [JSON.stringify(result.body)])].join('\n')
  for (const [what, secret] of Object.entries({ ...creds, name: fields.name, owner: fields.owner_id })) {
    assert.ok(!visible.includes(secret), `the ${what} leaked: ${visible}`)
  }
  return { result, calls, order: calls.map((c) => c.name), events, logged, creds }
}

const argsOf = (calls, name) => calls.find((c) => c.name === name).args
// One log line holds both the failed step's own message and the node id.
const assertLoggedWithNodeId = (logged, step) =>
  assert.ok(logged.some((l) => l.includes(`${step} broke`) && l.includes(NODE_ID)), `${step} and the node id in one line: ${logged}`)

test('success checks, creates the user, registers, and answers with the credentials', async () => {
  const { result, calls, order, logged, creds } = await run()
  assert.deepEqual(order, [CHECK, CREATE, REGISTER])
  assert.deepEqual(argsOf(calls, CHECK), { p_owner_id: OWNER_ID })
  assert.deepEqual(argsOf(calls, CREATE), { email: creds.email, password: creds.password, email_confirm: true })
  assert.match(creds.email, /^node-[0-9a-f-]{36}@magora\.internal$/)
  assert.match(creds.password, /^[0-9a-f]{64}$/)
  assert.deepEqual(argsOf(calls, REGISTER), {
    p_node_id: NODE_ID, p_owner_id: OWNER_ID, p_name: 'Willow Creek', p_hardware_type: 'rpi-4',
    p_lat: 40.1, p_lon: -105.2, p_elevation_m: 6300, p_elevation_unit: 'ft', p_habitat_type: 'wetland',
    p_species_whitelist: ['American Robin'],
  })
  assert.deepEqual(result, { status: 200, body: { node_id: NODE_ID, email: creds.email, password: creds.password } })
  assert.deepEqual(logged, [])
})

test('each registration gets its own credentials', async () => {
  const [a, b] = [await run(), await run()]
  assert.notEqual(a.creds.email, b.creds.email)
  assert.notEqual(a.creds.password, b.creds.password)
})

test('register_node gets all ten parameters when the optional fields are missing', async () => {
  const { name, hardware_type, lat, lon, habitat_type, owner_id } = FIELDS
  const { calls } = await run({ fields: { name, hardware_type, lat, lon, habitat_type, owner_id } })
  // As sent: JSON drops an undefined value, and PostgREST then finds no such function.
  assert.deepEqual(JSON.parse(JSON.stringify(argsOf(calls, REGISTER))), {
    p_node_id: NODE_ID, p_owner_id: OWNER_ID, p_name: 'Willow Creek', p_hardware_type: 'rpi-4',
    p_lat: 40.1, p_lon: -105.2, p_elevation_m: null, p_elevation_unit: 'ft', p_habitat_type: 'wetland',
    p_species_whitelist: null,
  })
})

test('zero is kept as a coordinate and an elevation', async () => {
  const { calls } = await run({ fields: { ...FIELDS, lat: 0, lon: 0, elevation_m: 0 } })
  const { p_lat, p_lon, p_elevation_m } = argsOf(calls, REGISTER)
  assert.deepEqual([p_lat, p_lon, p_elevation_m], [0, 0, 0])
})

for (const empty of [[], null, undefined]) {
  test(`a species whitelist of ${inspect(empty)} goes as null`, async () => {
    const { calls } = await run({ fields: { ...FIELDS, species_whitelist: empty } })
    assert.equal(argsOf(calls, REGISTER).p_species_whitelist, null)
  })
}

for (const [unit, sent] of [['m', 'm'], ['ft', 'ft'], [undefined, 'ft'], [null, 'ft'], ['M', 'ft'], ['km', 'ft']]) {
  test(`an elevation unit of ${inspect(unit)} goes as ${sent}`, async () => {
    const { calls } = await run({ fields: { ...FIELDS, elevation_unit: unit } })
    assert.equal(argsOf(calls, REGISTER).p_elevation_unit, sent)
  })
}

for (const [code, { status, error }] of Object.entries(REFUSALS)) {
  const refuse = () => ({ data: code, error: null, status: 200 })

  test(`${code} from the first check is ${status} and creates nothing`, async () => {
    const { result, order } = await run({ answers: { [CHECK]: refuse } })
    assert.deepEqual(order, [CHECK])
    assert.deepEqual(result, { status, body: { error, code } })
  })

  test(`${code} from register_node is ${status} and deletes the auth user only`, async () => {
    const { result, calls, order } = await run({ answers: { [REGISTER]: refuse } })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE])
    assert.deepEqual(argsOf(calls, DELETE), [NODE_ID])
    assert.deepEqual(result, { status, body: { error, code } })
  })
}

for (const [how, fail] of Object.entries(FAILURES)) {
  test(`first check ${how}: 500, nothing created`, async () => {
    const { result, order, logged } = await run({ answers: { [CHECK]: (c) => fail('check', c) } })
    assert.deepEqual(order, [CHECK])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.ok(logged.some((l) => l.includes('check broke')), 'the cause is logged')
  })

  test(`createUser ${how}: 500, nothing registered`, async () => {
    const { result, order, logged } = await run({ answers: { [CREATE]: (c) => fail('create', c) } })
    assert.deepEqual(order, [CHECK, CREATE])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.ok(logged.some((l) => l.includes('create broke')), 'the cause is logged')
  })

  test(`register_node ${how}: the auth user goes first, then the node, then 500`, async () => {
    const { result, calls, order, logged } = await run({ answers: { [REGISTER]: (c) => fail('register', c) } })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
    assert.deepEqual(argsOf(calls, DELETE), [NODE_ID])
    assert.deepEqual(argsOf(calls, CANCEL), { p_node_id: NODE_ID })
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.equal(logged.length, 1, 'only the cause is logged when the cleanup works')
    assertLoggedWithNodeId(logged, 'register')
    assert.ok(logged[0].includes('XX000'), 'with its code')
  })

  test(`deleteUser ${how} after an error: the node is still cancelled, and the node id is logged`, async () => {
    const { result, order, logged } = await run({
      answers: { [REGISTER]: (c) => FAILURES.rejects('register', c), [DELETE]: (c) => fail('delete', c) },
    })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assertLoggedWithNodeId(logged, 'delete')
  })

  test(`cancel_node_registration ${how}: 500, and the node id is logged`, async () => {
    const { result, order, logged } = await run({
      answers: { [REGISTER]: (c) => FAILURES.rejects('register', c), [CANCEL]: (c) => fail('cancel', c) },
    })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assertLoggedWithNodeId(logged, 'cancel')
  })

  test(`both cleanup steps fail (${how}): each is logged with the node id`, async () => {
    const { result, logged } = await run({
      answers: {
        [REGISTER]: (c) => fail('register', c), [DELETE]: (c) => fail('delete', c), [CANCEL]: (c) => fail('cancel', c),
      },
    })
    assert.deepEqual(result, { status: 500, body: FAILED })
    assertLoggedWithNodeId(logged, 'delete')
    assertLoggedWithNodeId(logged, 'cancel')
  })

  test(`deleteUser ${how} after a refusal: still the refusal, no cancel, and the node id is logged`, async () => {
    const { result, order, logged } = await run({
      answers: {
        [REGISTER]: () => ({ data: 'daily_limit', error: null, status: 200 }), [DELETE]: (c) => fail('delete', c),
      },
    })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE])
    assert.deepEqual(result, { status: 429, body: { error: REFUSALS.daily_limit.error, code: 'daily_limit' } })
    assertLoggedWithNodeId(logged, 'delete')
  })
}

// A late register_node is only safe to undo once the auth user is really gone.
test('deleteUser has answered before the cancel starts', async () => {
  const slowDelete = () => new Promise((done) => { setTimeout(() => done({ data: { user: null }, error: null }), 30) })
  const { events } = await run({ answers: { [REGISTER]: () => Promise.reject(new Error('lost')), [DELETE]: slowDelete } })
  assert.deepEqual(events.slice(-4), [`${DELETE} starts`, `${DELETE} ends`, `${CANCEL} starts`, `${CANCEL} ends`])
})

// A call that never answers must end like one that failed.
const never = () => new Promise(() => {})
const STALLS = [
  ['the first check', { [CHECK]: never }, [CHECK]],
  ['createUser', { [CREATE]: never }, [CHECK, CREATE]],
  ['register_node', { [REGISTER]: never }, [CHECK, CREATE, REGISTER, DELETE, CANCEL]],
  ['every cleanup step', { [REGISTER]: never, [DELETE]: never, [CANCEL]: never }, [CHECK, CREATE, REGISTER, DELETE, CANCEL]],
]
for (const [what, answers, order] of STALLS) {
  test(`${what} never answers: cleaned up, logged and 500`, { timeout: 5000 }, async () => {
    const got = await run({ answers, timeoutMs: 20 })
    assert.deepEqual(got.order, order)
    assert.deepEqual(got.result, { status: 500, body: FAILED })
    assert.equal(got.logged.length, Object.keys(answers).length)
    for (const line of got.logged) {
      assert.match(line, /no answer after 20 ms/)
      if (order.includes(REGISTER)) assert.ok(line.includes(NODE_ID), line)
    }
  })
}

test('by default a call gets 10 seconds, longer than the database gives a statement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let got
  run({ answers: { [CHECK]: never } }).then((r) => { got = r })
  const settle = () => new Promise((done) => { setImmediate(done) })
  await settle()
  t.mock.timers.tick(CALL_TIMEOUT_MS - 1)
  await settle()
  assert.equal(got, undefined)
  t.mock.timers.tick(1)
  await settle()
  assert.deepEqual(got?.result, { status: 500, body: FAILED })
  assert.equal(CALL_TIMEOUT_MS, 10_000)
})

test('no timer is left running after an answer', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  await run()
  assert.equal(timers(), before)
})

for (const answer of UNKNOWN_ANSWERS) {
  test(`${inspect(answer)} from the first check is an error: 500, nothing created`, async () => {
    const { result, order, logged } = await run({ answers: { [CHECK]: () => ({ data: answer, error: null, status: 200 }) } })
    assert.deepEqual(order, [CHECK])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.equal(logged.length, 1)
  })

  test(`${inspect(answer)} from register_node is an error: cleaned up in order, 500`, async () => {
    const { result, order, logged } = await run({ answers: { [REGISTER]: () => ({ data: answer, error: null, status: 200 }) } })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.equal(logged.length, 1)
  })
}

// supabase-js reports a 404 with an empty body as { data: null, error: null, status: 204 }. Neither
// function ran, and null would read as "allowed" or "inserted".
const EMPTY_404 = () => ({ data: null, error: null, status: 204 })

test('an empty 404 from the first check is an error, not a pass', async () => {
  const { result, order } = await run({ answers: { [CHECK]: EMPTY_404 } })
  assert.deepEqual(order, [CHECK])
  assert.deepEqual(result, { status: 500, body: FAILED })
})

test('an empty 404 from register_node is an error, not a saved node', async () => {
  const { result, order } = await run({ answers: { [REGISTER]: EMPTY_404 } })
  assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
  assert.deepEqual(result, { status: 500, body: FAILED })
})

test('no answer object at all is an error for either function', async () => {
  const first = await run({ answers: { [CHECK]: () => undefined } })
  assert.deepEqual(first.order, [CHECK])
  assert.deepEqual(first.result, { status: 500, body: FAILED })
  const second = await run({ answers: { [REGISTER]: () => undefined } })
  assert.deepEqual(second.order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
  assert.deepEqual(second.result, { status: 500, body: FAILED })
})

for (const [what, data] of [['no user', { user: null }], ['a user without an id', { user: {} }], ['no data', null]]) {
  test(`createUser answering with ${what} is 500, nothing registered`, async () => {
    const { result, order, logged } = await run({ answers: { [CREATE]: () => ({ data, error: null }) } })
    assert.deepEqual(order, [CHECK, CREATE])
    assert.deepEqual(result, { status: 500, body: FAILED })
    assert.equal(logged.length, 1)
  })
}

test('a thrown value that is not an Error is still cleaned up and answered', async () => {
  for (const thrown of [null, undefined, 'text']) {
    const { result, order } = await run({ answers: { [REGISTER]: () => Promise.reject(thrown) } })
    assert.deepEqual(order, [CHECK, CREATE, REGISTER, DELETE, CANCEL])
    assert.deepEqual(result, { status: 500, body: FAILED })
  }
})
