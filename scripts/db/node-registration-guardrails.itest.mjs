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
const NEW_FUNCTIONS = ['hidden_node_ids', 'hide_node', 'unhide_node']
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
    ok('hidden_node_ids is stable', rows.find((f) => f.name === 'hidden_node_ids')?.volatility === 's')
  })

  await check('hidden_node_ids with nothing hidden', async () => {
    const r = await asRole('anon', null, () => attempt('select public.hidden_node_ids() as ids'))
    ok('hidden_node_ids is an empty array, not null, when nothing is hidden', r.res?.rows[0]?.ids?.length === 0, detail(r))
  })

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
    const applied = await attempt(sql)
    ok('rollback applies once nothing is hidden', !applied.err, applied.err ? detail(applied) : '')
    if (applied.err) return
    ok('rollback drops hidden_nodes', (await one(`select to_regclass('public.hidden_nodes') as v`)).v === null)
    for (const f of ['hidden_node_ids()', 'hide_node(uuid, text)', 'unhide_node(uuid)']) {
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
