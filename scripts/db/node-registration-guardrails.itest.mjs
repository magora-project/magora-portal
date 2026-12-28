// Integration test for supabase/migrations/20261228_node_registration_guardrails.sql (spec
// docs/superpowers/specs/2026-12-27-node-registration-guardrails-design.md §6). Run by
// `npm run test:db` against a throwaway local stack. Everything runs in ONE transaction that ends in
// ROLLBACK: roles.sql, the baseline and every migration are applied inside it, each check runs under
// a savepoint, and nothing survives the itest, on success or failure.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { connect } from './pg.mjs'
import { listMigrationFiles, transactionLayout } from './apply-migrations.mjs'
import { MIGRATIONS, ROLES } from './baseline-proof.mjs'

let pass = 0, fail = 0
const ok = (n, c, extra = '') => { if (c) { pass++; console.log('  ok  ', n) } else { fail++; console.log('  FAIL', n, extra) } }

const port = Number(process.env.MAGORA_LOCAL_DB_PORT)
const client = await connect('MAGORA_LOCAL_DB_URL', { writeTarget: 'local', localPorts: [port] })
const q = (sql, params) => client.query(sql, params)

const MIGRATION = '20261228_node_registration_guardrails.sql'
const ROLLBACK_FILE = join(MIGRATIONS, 'rollbacks', '20261228_node_registration_guardrails.rollback.sql')

// S: steward of both nodes. X: a signed-in stranger. L: the listener who follows both journals.
// H: the node that gets hidden. V: the node that stays visible.
const S = randomUUID(), X = randomUUID(), L = randomUUID()
const H = randomUUID(), V = randomUUID()
const NODES = {
  H: { id: H, name: 'Itest Hidden', detection: randomUUID(), pulse: randomUUID() },
  V: { id: V, name: 'Itest Visible', detection: randomUUID(), pulse: randomUUID() },
}
const NEW_FUNCTIONS = ['hidden_node_ids', 'hide_node', 'unhide_node', 'node_registration_refusal', 'register_node', 'cancel_node_registration']
const HIDE_TABLES = ['nodes', 'detections', 'aci_logs', 'node_habitat', 'pulses', 'pulse_narratives', 'node_reports', 'node_status_events']

// Run `fn` under a savepoint that is always rolled back; a thrown error is a failed check.
async function check(name, fn) {
  await q('savepoint s')
  try { await fn() } catch (e) { ok(name, false, `threw ${e.code ?? ''} ${e.message}`) }
  finally {
    try { await q('reset role') } catch { /* ignore */ }
    await q('rollback to savepoint s')
    await q('release savepoint s')
  }
}
async function asRole(role, uid, fn) {
  await q(`set local role ${role}`)
  await q(`select set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', $2::text)::text, true)`, [uid, role])
  try { return await fn() } finally { await q('reset role') }
}
// Run sql in a nested savepoint; return { res } or { err } so an expected error leaves the check usable.
async function attempt(sql, params) {
  await q('savepoint a')
  try { const res = await q(sql, params); await q('release savepoint a'); return { res } }
  catch (err) { await q('rollback to savepoint a'); await q('release savepoint a'); return { err } }
}
const privilegeDenied = (err) => err?.code === '42501' && /^permission denied/.test(err.message)
const raised = (err, pattern) => err?.code === 'P0001' && pattern.test(err.message)
const detail = (r) => (r.err ? `${r.err.code} ${r.err.message}` : `succeeded, ${JSON.stringify(r.res?.rows)}`)
const one = async (sql, params) => (await q(sql, params)).rows[0]

const asService = (sql, params) => asRole('service_role', null, () => attempt(sql, params))
const hideNode = (id, reason) => asService(`select public.hide_node($1, $2) as name`, [id, reason])
const unhideNode = (id) => asService(`select public.unhide_node($1) as name`, [id])
// For checks that need H hidden first: a failure to hide must fail the check, not weaken it.
async function mustHide(id = H) {
  const r = await hideNode(id, 'spam')
  if (r.err) throw r.err
}

// Registration. now() is fixed for the whole transaction, so an age is exact: a node aged '7 days'
// was created exactly 7 days ago. An auth user is needed for an owner (foreign key) and for a new node.
async function addUser() {
  const id = randomUUID()
  await q('insert into auth.users (id, email) values ($1, $2)', [id, `${id}@itest.invalid`])
  return id
}
async function addNodes(owner, count, age, id = null) {
  const { rows } = await q(`
    insert into public.nodes (id, owner_id, name, created_at)
    select coalesce($4::uuid, gen_random_uuid()), $1, 'Itest Filler', now() - $3::interval from generate_series(1, $2)
    returning id`, [owner, count, age, id])
  return rows.map((r) => r.id)
}
// The shared fixture nodes were created now(); move them out of both windows so each check counts its own.
const ageFixtures = () => q(`update public.nodes set created_at = now() - interval '30 days'`)
async function refusalIs(name, owner, want) {
  const r = await asService('select public.node_registration_refusal($1) as code', [owner])
  ok(name, !r.err && r.res.rows[0].code === want, `want ${want}, ${detail(r)}`)
}
// By parameter name, as PostgREST calls it.
const register = (nodeId, ownerId, over = {}) => {
  const f = { name: 'Itest New', hardware: 'rpi-5', lat: 32.25, lon: -110.75, elevation: 812.5, unit: 'm', habitat: 'desert', whitelist: null, ...over }
  return asService(`
    select public.register_node(p_node_id => $1, p_owner_id => $2, p_name => $3, p_hardware_type => $4, p_lat => $5, p_lon => $6,
      p_elevation_m => $7, p_elevation_unit => $8, p_habitat_type => $9, p_species_whitelist => $10::jsonb) as code`,
  [nodeId, ownerId, f.name, f.hardware, f.lat, f.lon, f.elevation, f.unit, f.habitat, f.whitelist])
}
const cancel = (id) => asService('select public.cancel_node_registration(p_node_id => $1)', [id])
const returned = (r, want) => !r.err && r.res.rows[0].code === want
const nodeExists = async (id) => (await one('select exists (select 1 from public.nodes where id = $1) as v', [id])).v
const nodeCount = async () => (await one('select count(*)::int as n from public.nodes')).n
// For setup steps: a failure must fail the check, not weaken it.
async function mustSucceed(promise) {
  const r = await promise
  if (r.err) throw r.err
}

// Every path a node's rows can be read by. Each returns one key per row; label() turns it into H or V.
const PATHS = [
  ['nodes', 'select id as k from public.nodes'],
  ['detections', 'select node_id as k from public.detections'],
  ['aci_logs', 'select node_id as k from public.aci_logs'],
  ['node_habitat', 'select node_id as k from public.node_habitat'],
  ['pulses', 'select node_id as k from public.pulses'],
  ['pulse_narratives', 'select pulse_id as k from public.pulse_narratives'],
  ['node_reports', 'select node_id as k from public.node_reports'],
  ['node_status_events', 'select node_id as k from public.node_status_events'],
  ['occurrences_view', 'select "datasetName" as k from public.occurrences_view'],
  ['public_journal_followers', 'select node_id as k from public.public_journal_followers'],
]
const LABELS = new Map(Object.entries(NODES).flatMap(([label, n]) => [n.id, n.name, n.pulse].map((k) => [k, label])))
const READERS = [['anon', 'anon', null], ['stranger', 'authenticated', X], ['steward', 'authenticated', S], ['hidden node', 'authenticated', H]]

// Read `sql` as the role and compare the rows' labels with `want` ('V' or 'H,V').
async function reads(name, role, uid, sql, want) {
  const r = await asRole(role, uid, () => attempt(sql))
  const got = r.res?.rows.map((row) => LABELS.get(row.k) ?? String(row.k)).sort().join(',')
  ok(name, got === want, r.err ? detail(r) : `got [${got}], want [${want}]`)
}
async function everyReader(when, want) {
  for (const [reader, role, uid] of READERS) {
    for (const [path, sql] of PATHS) await reads(`${when}: ${reader} reads ${want} from ${path}`, role, uid, sql, want)
  }
}

// What the rollback must restore exactly: the four replaced objects and every policy in public.
async function definitions() {
  const { rows: functions } = await q(`
    select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as def, p.proacl::text as acl
    from pg_proc p where p.oid in ('public.claim_node_insights(integer)'::regprocedure, 'public.set_node_banner(uuid, text)'::regprocedure)
    order by 1`)
  const { rows: views } = await q(`
    select c.oid::regclass::text as name, pg_get_viewdef(c.oid) as def, c.reloptions::text as options, c.relacl::text as acl
    from pg_class c where c.oid in ('public.occurrences_view'::regclass, 'public.public_journal_followers'::regclass)
    order by 1`)
  const { rows: policies } = await q(`
    select tablename, policyname, permissive, roles::text as roles, cmd, qual, with_check
    from pg_policies where schemaname = 'public' order by 1, 2`)
  return { functions, views, policies }
}
const restrictivePolicies = async () => (await q(`
  select tablename, policyname, cmd, roles::text[] as roles, qual, with_check
  from pg_policies where schemaname = 'public' and permissive = 'RESTRICTIVE' order by 1, 2`)).rows

try {
  await q('BEGIN')
  const savedPath = (await one(`select current_setting('search_path') as v`)).v
  const savedCheck = (await one(`select current_setting('check_function_bodies') as v`)).v
  const restore = async () => {
    await q(`select set_config('search_path', $1, true), set_config('check_function_bodies', $2, true)`, [savedPath, savedCheck])
  }

  // The baseline (20260625_baseline_prehistory.sql) is one of the files listMigrationFiles returns,
  // sorted first, so one loop applies it and every migration after it.
  await q(readFileSync(ROLES, 'utf8'))
  await restore()
  let layoutFailed = false
  let before = null
  for (const path of listMigrationFiles(MIGRATIONS)) {
    let sql = readFileSync(path, 'utf8')
    const { own, problem } = transactionLayout(sql)
    if (problem) { ok(`${basename(path)}: transaction layout`, false, problem); layoutFailed = true; break }
    if (basename(path) === MIGRATION) {
      ok('migration has no transaction control', !own)
      before = await definitions()
    }
    if (own) {
      const begins = sql.match(/^begin;$/gim) ?? [], commits = sql.match(/^commit;$/gim) ?? []
      sql = sql.replace(/^begin;$/im, '').replace(/^commit;$/im, '')
      if (begins.length !== 1 || commits.length !== 1 || transactionLayout(sql).own !== false) {
        ok(`${basename(path)}: strippable begin;/commit; lines`, false, `begin x${begins.length}, commit x${commits.length}`)
        layoutFailed = true
        break
      }
    }
    await q(sql)
    await restore()
  }
  if (layoutFailed) throw new Error('could not apply the migrations')
  ok(`${MIGRATION} is applied`, before !== null)

  // Fixtures, as postgres. A node's id is also its auth user's id. No range allowlist covers the
  // location, so both detections stay 'unchecked' and are claimable.
  await q(`insert into auth.users (id, email) values ($1, 's@itest.invalid'), ($2, 'x@itest.invalid'), ($3, 'l@itest.invalid'), ($4, 'h@itest.invalid'), ($5, 'v@itest.invalid')`, [S, X, L, H, V])
  await q(`insert into public.listeners (id, handle, follows_public) values ($1, 'itest_listener', true)`, [L])
  for (const n of Object.values(NODES)) {
    await q(`insert into public.nodes (id, owner_id, name, location) values ($1, $2, $3, st_setsrid(st_makepoint(-110.9, 32.2), 4326))`, [n.id, S, n.name])
    await q(`insert into public.detections (id, node_id, species_name, raw_label, confidence, detected_at) values ($1, $2, 'Itest Robin', 'Itestus robinus', 0.9, now())`, [n.detection, n.id])
    await q(`insert into public.aci_logs (node_id, aci_score) values ($1, 1.5)`, [n.id])
    await q(`insert into public.node_habitat (node_id, notes) values ($1, 'itest')`, [n.id])
    await q(`insert into public.pulses (id, node_id, kind, window_start, window_end, cadence, score, weights_version) values ($1, $2, 'novel_detection', now() - interval '1 day', now(), 'daily', 1, 'v1')`, [n.pulse, n.id])
    await q(`insert into public.pulse_narratives (pulse_id, voice, narrative) values ($1, 'node', 'itest')`, [n.pulse])
    await q(`insert into public.node_reports (node_id, cadence, period_key, payload) values ($1, 'daily', '2026-12-27', '{}')`, [n.id])
    await q(`insert into public.node_status_events (node_id, status, at) values ($1, 'online', now())`, [n.id])
    await q(`insert into public.journal_follows (follower_id, node_id) values ($1, $2)`, [L, n.id])
  }

  await check('hidden: reads', async () => {
    const r = await hideNode(H, 'spam')
    ok("hide_node returns the node's name", r.res?.rows[0]?.name === NODES.H.name, detail(r))
    if (r.err) throw r.err
    await everyReader('hidden', 'V')
    for (const [path, sql] of PATHS.filter(([p]) => p !== 'public_journal_followers')) {
      await reads(`hidden: service_role still reads H,V from ${path}`, 'service_role', null, sql, 'H,V')
    }
    const own = await asRole('authenticated', S, () => attempt('select id from public.nodes where owner_id = $1', [S]))
    ok("the steward's own nodes read returns only the visible node", own.res?.rows.length === 1 && own.res.rows[0].id === V, detail(own))
  })

  await check('unhidden: reads', async () => {
    await mustHide()
    const r = await unhideNode(H)
    ok("unhide_node returns the node's name", r.res?.rows[0]?.name === NODES.H.name, detail(r))
    if (r.err) throw r.err
    await everyReader('unhidden', 'H,V')
  })

  const UPLOADS = [
    ['detections', `insert into public.detections (node_id, species_name, raw_label, confidence) values ($1, 'Itest Robin', 'Itestus robinus', 0.8)`],
    ['aci_logs', `insert into public.aci_logs (node_id, aci_score) values ($1, 2)`],
  ]
  await check('uploads', async () => {
    await mustHide()
    for (const [table, sql] of UPLOADS) {
      const h = await asRole('authenticated', H, () => attempt(sql, [H]))
      ok(`a hidden node cannot upload to ${table}`, h.err?.code === '42501' && /row-level security/.test(h.err.message) && /hidden nodes cannot upload/.test(h.err.message), detail(h))
      const v = await asRole('authenticated', V, () => attempt(sql, [V]))
      ok(`a visible node uploads to ${table}`, !v.err && v.res.rowCount === 1, detail(v))
    }
    const r = await unhideNode(H)
    if (r.err) throw r.err
    for (const [table, sql] of UPLOADS) {
      const h = await asRole('authenticated', H, () => attempt(sql, [H]))
      ok(`an unhidden node uploads to ${table} again`, !h.err && h.res.rowCount === 1, detail(h))
    }
  })

  await check('hide_node and unhide_node arguments', async () => {
    const unknown = await hideNode(randomUUID(), 'spam')
    ok('hide_node raises for an unknown id', raised(unknown.err, /node not found/), detail(unknown))
    for (const [label, reason] of [["''", ''], ["'  '", '  '], ['a newline', '\n'], ['null', null]]) {
      const r = await hideNode(H, reason)
      ok(`hide_node raises for reason ${label}`, raised(r.err, /reason/), detail(r))
    }
    const visible = await unhideNode(V)
    ok('unhide_node raises for a visible node', raised(visible.err, /not hidden/), detail(visible))

    await mustHide()
    // now() is fixed for the whole transaction, so move hidden_at or an overwrite would not show.
    await q(`update public.hidden_nodes set hidden_at = now() - interval '1 day' where node_id = $1`, [H])
    const again = await hideNode(H, 'other')
    ok('hiding a hidden node succeeds', again.res?.rows[0]?.name === NODES.H.name, detail(again))
    const row = await one(`select reason, hidden_at = now() - interval '1 day' as kept from public.hidden_nodes where node_id = $1`, [H])
    ok('hiding a hidden node keeps the first reason', row?.reason === 'spam', JSON.stringify(row))
    ok('hiding a hidden node keeps the first time', row?.kept === true, JSON.stringify(row))
  })

  await check('claim_node_insights', async () => {
    await mustHide()
    const claim = () => asService('select id from public.claim_node_insights(20) as id')
    const hidden = await claim()
    ok('claim_node_insights skips the hidden node', hidden.res?.rows.map((r) => r.id).join() === NODES.V.detection, detail(hidden))
    const r = await unhideNode(H)
    if (r.err) throw r.err
    const shown = await claim()
    ok('claim_node_insights claims it once unhidden', shown.res?.rows.map((x) => x.id).join() === NODES.H.detection, detail(shown))
  })
  // The hidden test must sit inside the LIMIT, or a hidden node's newer rows would fill every batch.
  await check('claim_node_insights is not starved by hidden rows', async () => {
    await mustHide()
    await q(`update public.detections set detected_at = now() - interval '1 hour' where id = $1`, [NODES.V.detection])
    const r = await asService('select id from public.claim_node_insights(1) as id')
    ok('claim_node_insights(1) passes over a newer hidden row', r.res?.rows.map((x) => x.id).join() === NODES.V.detection, detail(r))
  })
  // Already true before this migration (20261221_function_execute_grants): this guards against the
  // migration granting it back.
  for (const role of ['anon', 'authenticated']) {
    await check(`${role} still cannot execute claim_node_insights`, async () => {
      const r = await asRole(role, X, () => attempt('select public.claim_node_insights(20)'))
      ok(`${role} still cannot execute claim_node_insights`, privilegeDenied(r.err), detail(r))
    })
  }

  await check('set_node_banner', async () => {
    await mustHide()
    const banner = (id) => asRole('authenticated', S, () => attempt('select id from public.set_node_banner($1, null)', [id]))
    const h = await banner(H)
    ok('set_node_banner refuses a hidden node as not found', raised(h.err, /^node not found$/), detail(h))
    const v = await banner(V)
    ok("set_node_banner returns the visible node's row", v.res?.rows[0]?.id === V, detail(v))
  })

  for (const role of ['anon', 'authenticated']) {
    await check(`${role}: hidden_nodes and its functions`, async () => {
      await mustHide()
      for (const [label, sql, params] of [
        ['select hidden_nodes', 'select * from public.hidden_nodes', []],
        ['insert hidden_nodes', `insert into public.hidden_nodes (node_id, reason) values ($1, 'x')`, [V]],
        ['update hidden_nodes', `update public.hidden_nodes set reason = 'x'`, []],
        ['delete hidden_nodes', 'delete from public.hidden_nodes', []],
        ['execute hide_node', `select public.hide_node($1, 'x')`, [V]],
        ['execute unhide_node', 'select public.unhide_node($1)', [H]],
      ]) {
        const r = await asRole(role, S, () => attempt(sql, params))
        ok(`${role} cannot ${label}`, privilegeDenied(r.err), detail(r))
      }
      const ids = await asRole(role, X, () => attempt('select public.hidden_node_ids() as ids'))
      ok(`${role} can execute hidden_node_ids`, ids.res?.rows[0]?.ids?.join() === H, detail(ids))
    })
  }
  await check('hidden_nodes and function definitions', async () => {
    const table = await one(`select relrowsecurity as rls from pg_class where oid = 'public.hidden_nodes'::regclass`)
    ok('hidden_nodes has RLS enabled', table.rls === true)
    const fk = await one(`select confdeltype as action from pg_constraint where conrelid = 'public.hidden_nodes'::regclass and contype = 'f' and confrelid = 'public.nodes'::regclass`)
    ok('hidden_nodes rows go with their node', fk?.action === 'c', JSON.stringify(fk))
    const { rows } = await q(`
      select proname as name, prosecdef as definer, provolatile as volatility, coalesce(proconfig::text, '') as config
      from pg_proc where pronamespace = 'public'::regnamespace and proname = any ($1)`, [NEW_FUNCTIONS])
    ok('every new function exists once', rows.map((f) => f.name).sort().join() === [...NEW_FUNCTIONS].sort().join(), JSON.stringify(rows))
    for (const f of rows) ok(`${f.name} is SECURITY DEFINER with a fixed search_path`, f.definer && f.config === '{search_path=public}', JSON.stringify(f))
    for (const name of ['hidden_node_ids', 'node_registration_refusal']) ok(`${name} is stable`, rows.find((f) => f.name === name)?.volatility === 's')
    // A stable function would count with the snapshot taken before it waited for the lock.
    for (const name of ['register_node', 'cancel_node_registration']) ok(`${name} is volatile`, rows.find((f) => f.name === name)?.volatility === 'v')
  })

  await check('hidden_node_ids with nothing hidden', async () => {
    const r = await asRole('anon', null, () => attempt('select public.hidden_node_ids() as ids'))
    ok('hidden_node_ids is an empty array, not null, when nothing is hidden', r.res?.rows[0]?.ids?.length === 0, detail(r))
  })

  await check('account_limit', async () => {
    await ageFixtures()
    const owner = await addUser()
    await addNodes(owner, 4, '6 days 23 hours 59 minutes')
    await refusalIs('account_limit: 4 nodes in the last 7 days is allowed', owner, null)
    const [fifth] = await addNodes(owner, 1, '6 days 23 hours 59 minutes')
    await refusalIs('account_limit: 5 nodes in the last 7 days is refused', owner, 'account_limit')
    await refusalIs("account_limit: another account's nodes do not count", await addUser(), null)
    await q(`update public.nodes set created_at = now() - interval '7 days 1 minute' where id = $1`, [fifth])
    await refusalIs('account_limit: 5 nodes, one 7 days and 1 minute old, is allowed', owner, null)
  })

  await check('daily_limit', async () => {
    await ageFixtures()
    const asker = await addUser(), a = await addUser(), b = await addUser()
    await addNodes(a, 10, '23 hours 59 minutes')
    await addNodes(b, 8, '1 minute')
    await addNodes(asker, 1, '1 minute') // the asker's own nodes count too
    await refusalIs('daily_limit: 19 nodes in the last 24 hours is allowed', asker, null)
    const [twentieth] = await addNodes(b, 1, '23 hours 59 minutes')
    await refusalIs('daily_limit: 20 nodes in the last 24 hours is refused', asker, 'daily_limit')
    await mustHide(twentieth)
    await refusalIs('daily_limit: 20 nodes, one hidden, is allowed', asker, null)
    await mustSucceed(unhideNode(twentieth))
    await refusalIs('daily_limit: unhiding the node counts it again', asker, 'daily_limit')
    await q(`update public.nodes set created_at = now() - interval '24 hours 1 minute' where id = $1`, [twentieth])
    await refusalIs('daily_limit: 20 nodes, one 24 hours and 1 minute old, is allowed', asker, null)
  })

  await check('account_hidden_node', async () => {
    await ageFixtures()
    const owner = await addUser()
    const [old] = await addNodes(owner, 1, '400 days')
    await refusalIs('account_hidden_node: an owner with no hidden node is allowed', owner, null)
    await mustHide(old)
    await refusalIs('account_hidden_node: an owner with an old hidden node is refused', owner, 'account_hidden_node')
    await refusalIs('account_hidden_node: another account is not affected', await addUser(), null)
    await mustSucceed(unhideNode(old))
    await refusalIs('account_hidden_node: allowed again after unhide_node', owner, null)
  })

  await check('node_identity', async () => {
    await ageFixtures()
    await refusalIs('node_identity: a node cannot own a node', V, 'node_identity')
    await refusalIs('node_identity: its steward can', S, null)
  })

  await check('refusal order', async () => {
    await ageFixtures()
    const owner = await addUser(), other = await addUser()
    await addNodes(S, 1, '30 days', owner)
    const [hidden] = await addNodes(owner, 1, '30 days')
    await mustHide(hidden)
    await addNodes(owner, 5, '1 hour')
    await addNodes(other, 20, '1 hour')
    await refusalIs('order: node_identity first', owner, 'node_identity')
    await q('delete from public.nodes where id = $1', [owner])
    await refusalIs('order: then account_hidden_node', owner, 'account_hidden_node')
    await mustSucceed(unhideNode(hidden))
    await refusalIs('order: then account_limit', owner, 'account_limit')
    await q('delete from public.nodes where owner_id = $1', [owner])
    await refusalIs('order: then daily_limit', owner, 'daily_limit')
  })

  await check('register_node stores the node', async () => {
    await ageFixtures()
    const owner = await addUser()
    const stored = (id) => one(`
      select owner_id, name, hardware_type, st_x(location) as lon, st_y(location) as lat, st_srid(location) as srid, elevation_m,
        elevation_unit, habitat_type, is_active, species_whitelist, species_whitelist is null as no_whitelist, created_at = now() as is_new
      from public.nodes where id = $1`, [id])
    const full = await addUser()
    const r = await register(full, owner, { whitelist: '["Itest Robin","Itest Wren"]' })
    ok('register_node returns null when it inserts', returned(r, null), detail(r))
    const row = await stored(full)
    for (const [column, want] of Object.entries({
      owner_id: owner, name: 'Itest New', hardware_type: 'rpi-5', lon: -110.75, lat: 32.25, srid: 4326, elevation_m: 812.5,
      elevation_unit: 'm', habitat_type: 'desert', is_active: true, species_whitelist: ['Itest Robin', 'Itest Wren'], is_new: true,
    })) ok(`register_node stores ${column}`, JSON.stringify(row?.[column]) === JSON.stringify(want), JSON.stringify(row))

    for (const [label, whitelist] of [['JSON null', 'null'], ['SQL null', null]]) {
      const id = await addUser()
      const bare = await register(id, owner, { whitelist, elevation: null, unit: 'ft' })
      const got = await stored(id)
      ok(`register_node stores a ${label} whitelist as SQL null`, returned(bare, null) && got?.no_whitelist === true, `${detail(bare)} ${JSON.stringify(got)}`)
      ok(`register_node stores no elevation, in ft (${label} whitelist)`, got?.elevation_m === null && got?.elevation_unit === 'ft', JSON.stringify(got))
    }
  })

  await check('register_node enforces the limits', async () => {
    await ageFixtures()
    const owner = await addUser(), fifth = await addUser(), sixth = await addUser()
    await addNodes(owner, 4, '1 hour')
    const last = await register(fifth, owner)
    ok('register_node inserts the fifth node', returned(last, null) && await nodeExists(fifth), detail(last))
    const count = await nodeCount()
    const over = await register(sixth, owner)
    ok('register_node returns account_limit for the sixth', returned(over, 'account_limit'), detail(over))
    await addNodes(await addUser(), 15, '1 hour')
    const daily = await register(sixth, await addUser())
    ok('register_node returns daily_limit for the twenty-first', returned(daily, 'daily_limit'), detail(daily))
    ok('a refused register_node inserts nothing', await nodeCount() === count + 15)
  })

  await check('register_node raises', async () => {
    await ageFixtures()
    const owner = await addUser(), node = await addUser(), missing = randomUUID()
    const noOwner = await register(node, null)
    ok('register_node raises for a null owner', raised(noOwner.err, /owner/), detail(noOwner))
    ok('register_node inserts nothing for a null owner', !await nodeExists(node))
    const noUser = await register(missing, owner)
    ok('register_node raises without an auth user', raised(noUser.err, /auth user/), detail(noUser))
    ok('register_node inserts nothing without an auth user', !await nodeExists(missing))
  })

  await check('cancelling a registration', async () => {
    await ageFixtures()
    const owner = await addUser(), node = await addUser()
    const count = await nodeCount()
    const r = await register(node, owner)
    ok('cleanup: register_node succeeds first', returned(r, null), detail(r))
    await q('delete from auth.users where id = $1', [node])
    ok('cleanup: deleting the auth user leaves the node', await nodeExists(node))
    const c = await cancel(node)
    ok('cleanup: cancel_node_registration deletes the node', !c.err && !await nodeExists(node), detail(c))
    ok('cleanup: it deletes no other node', await nodeCount() === count)
    const late = await register(node, owner)
    ok('cleanup: a late register_node raises', raised(late.err, /auth user/), detail(late))
    ok('cleanup: a late register_node inserts nothing', !await nodeExists(node))
  })

  await check('cancel_node_registration limits', async () => {
    await ageFixtures()
    // Neither id has an auth user, as after provision-node's first cleanup step.
    const [old] = await addNodes(S, 1, '61 minutes'), [recent] = await addNodes(S, 1, '59 minutes')
    const kept = await cancel(old)
    ok('cancel_node_registration leaves a node created 61 minutes ago', !kept.err && await nodeExists(old), detail(kept))
    const gone = await cancel(recent)
    ok('cancel_node_registration deletes a node created 59 minutes ago', !gone.err && !await nodeExists(recent), detail(gone))
    // provision-node still cancels when deleting the auth user failed.
    const node = await addUser()
    await mustSucceed(register(node, await addUser()))
    const withUser = await cancel(node)
    ok('cancel_node_registration deletes a node whose auth user is still there', !withUser.err && !await nodeExists(node), detail(withUser))
    const unknown = await cancel(randomUUID())
    ok('cancel_node_registration succeeds for an unknown id', !unknown.err, detail(unknown))
  })

  // One connection cannot show two callers taking turns (node-registration-check.mjs does), but it can
  // show that each function takes the lock, takes it before anything else, and takes the same one.
  await check('the registration lock', async () => {
    const locks = async () => (await q(`
      select classid::text || ':' || objid::text || ':' || objsubid::text as key from pg_locks
      where locktype = 'advisory' and pid = pg_backend_pid() and mode = 'ExclusiveLock' and granted`)).rows.map((r) => r.key).join()
    const taken = {}
    for (const [name, call] of [['register_node', () => register(V, V)], ['cancel_node_registration', () => cancel(randomUUID())]]) {
      await q('savepoint l')
      const free = await locks()
      const r = await call()
      taken[name] = await locks()
      ok(`${name} holds a lock until its transaction ends`, !r.err && free === '' && taken[name] !== '', `before [${free}], after [${taken[name]}], ${detail(r)}`)
      await q('rollback to savepoint l')
      await q('release savepoint l')
      const src = (await one(`select prosrc from pg_proc where pronamespace = 'public'::regnamespace and proname = $1`, [name]))?.prosrc ?? ''
      ok(`${name} takes the lock as its first statement`, /^\s*(declare\b[^:=]*?)?\bbegin\s+perform pg_advisory_xact_lock\(hashtext\('magora\.node_registration'\)\);/i.test(src.replace(/--.*$/gm, '')), src)
    }
    ok('both functions take the same lock', !!taken.register_node && taken.register_node === taken.cancel_node_registration, JSON.stringify(taken))
  })

  for (const role of ['anon', 'authenticated']) {
    await check(`${role}: registration functions`, async () => {
      for (const [name, sql, params] of [
        ['node_registration_refusal', 'select public.node_registration_refusal($1)', [X]],
        ['register_node', `select public.register_node($1, $2, 'x', 'x', 1, 1, null, 'ft', 'x', null)`, [L, X]],
        ['cancel_node_registration', 'select public.cancel_node_registration($1)', [V]],
      ]) {
        const r = await asRole(role, X, () => attempt(sql, params))
        ok(`${role} cannot execute ${name}`, privilegeDenied(r.err), detail(r))
      }
    })
  }

  await check('every table that references nodes is covered', async () => {
    const UNCOVERED = new Map([
      ['node_follows', 'own rows only'],
      ['journal_follows', 'own rows only'],
      ['hidden_nodes', 'no client access'],
    ])
    const { rows } = await q(`
      select distinct c.relname as name
      from pg_constraint k join pg_class c on c.oid = k.conrelid
      where k.contype = 'f' and k.confrelid = 'public.nodes'::regclass and c.relnamespace = 'public'::regnamespace
      order by 1`)
    const referencing = rows.map((r) => r.name)
    const policies = (await restrictivePolicies()).filter((p) => p.cmd === 'SELECT'
      && p.roles.includes('anon') && p.roles.includes('authenticated')
      && (p.tablename === 'pulse_narratives' ? /pulses/ : /hidden_node_ids/).test(p.qual))
    const covered = new Set(policies.map((p) => p.tablename))
    // node-registration-check.mjs measures why, on detections only.
    for (const name of ['detections', 'aci_logs']) {
      ok(`the ${name} read policy hides a null answer`, /^COALESCE\(.*, false\)$/s.test(policies.find((p) => p.tablename === name)?.qual ?? ''))
    }
    // nodes itself and pulse_narratives have no foreign key to nodes, so name them.
    for (const name of new Set([...referencing, 'nodes', 'pulse_narratives'])) {
      ok(`every table that references nodes is covered: ${name}`, covered.has(name) !== UNCOVERED.has(name), UNCOVERED.has(name) ? 'listed as uncovered, but has a policy' : 'no restrictive SELECT policy and no listed reason')
    }
    for (const name of UNCOVERED.keys()) ok(`uncovered table ${name} still references nodes`, referencing.includes(name))
  })

  // Last: the rollback's changes are rolled back with the rest.
  await check('rollback', async () => {
    let sql
    try { sql = readFileSync(ROLLBACK_FILE, 'utf8') } catch (e) { ok('rollback file exists', false, e.message); return }
    ok('rollback has no transaction control', !transactionLayout(sql).own)

    await mustHide()
    const during = JSON.stringify(await definitions())
    const refused = await attempt(sql)
    ok('rollback refuses while a node is hidden', raised(refused.err, /hidden/), detail(refused))
    ok('a refused rollback changes nothing', JSON.stringify(await definitions()) === during)
    // attempt() undoes a failed file whatever it did, so also pin that the refusal comes first.
    const guard = sql.replace(/--.*$/gm, '').split(/raise exception/i)[0]
    ok('rollback checks before it changes anything', !/\b(drop|alter|create|grant|revoke|delete|update)\b/i.test(guard))

    // Either change makes the rollback deadlock with visitors' reads, which one connection cannot show.
    const code = sql.replace(/--.*$/gm, '')
    ok('rollback does not block reads of hidden_nodes', /lock table public\.hidden_nodes in share row exclusive mode/i.test(code))
    ok('rollback drops the pulse_narratives policy first', /^[^;]*on public\.pulse_narratives$/i.test(code.slice(code.search(/drop policy/i)).split(';')[0].trim()))

    const r = await unhideNode(H)
    if (r.err) throw r.err
    const signatures = ['hidden_node_ids()', 'hide_node(uuid, text)', 'unhide_node(uuid)', 'node_registration_refusal(uuid)',
      'register_node(uuid, uuid, text, text, double precision, double precision, double precision, text, text, jsonb)', 'cancel_node_registration(uuid)']
    // A wrong signature here would read as dropped.
    for (const f of signatures) ok(`before the rollback there is ${f}`, (await one('select to_regprocedure($1) as v', [`public.${f}`])).v !== null)
    const applied = await attempt(sql)
    ok('rollback applies once nothing is hidden', !applied.err, applied.err ? detail(applied) : '')
    if (applied.err) return
    ok('rollback drops hidden_nodes', (await one(`select to_regclass('public.hidden_nodes') as v`)).v === null)
    for (const f of signatures) {
      ok(`rollback drops ${f}`, (await one('select to_regprocedure($1) as v', [`public.${f}`])).v === null)
    }
    const left = (await restrictivePolicies()).filter((p) => HIDE_TABLES.includes(p.tablename))
    ok('rollback leaves no restrictive policy', left.length === 0, JSON.stringify(left))
    const after = await definitions()
    for (const kind of ['functions', 'views', 'policies']) {
      ok(`rollback restores the ${kind} exactly`, before !== null && before[kind].length > 0 && JSON.stringify(after[kind]) === JSON.stringify(before[kind]), JSON.stringify({ before: before?.[kind], after: after[kind] }))
    }
    await everyReader('rolled back', 'H,V')
  })
} catch (e) {
  fail++
  console.log('  FAIL itest aborted:', e.code ?? '', e.message)
} finally {
  try { await q('ROLLBACK') } catch (e) { fail++; console.log('  FAIL rollback', e.message) }
  await client.end()
}

console.log(`node-registration-guardrails itest: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
