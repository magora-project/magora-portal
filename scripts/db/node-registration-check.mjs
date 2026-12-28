// Speed and concurrency checks for supabase/migrations/20261228_node_registration_guardrails.sql (spec
// docs/superpowers/specs/2026-12-27-node-registration-guardrails-design.md §3.2, §3.6, §6). They need
// committed rows and several connections, so this is not an *.itest.mjs sharing the `npm run test:db`
// stack: it starts its own throwaway local Supabase stack.
//
//   node scripts/db/node-registration-check.mjs
//
// 1. Speed: with every earlier migration applied and 500,000 detections, it measures the map's and the
//    node page's reads as anon. It then applies the migration, hides 10 of the 20 nodes and measures again.
//    A report's deep page read gets its own shape, 3 uneven nodes and nothing hidden: with few nodes a hide
//    policy can make Postgres expect almost no rows and choose a sort (spec §3.2).
// 2. Concurrency: with one place left, two connections call register_node at once. The same scenario then
//    runs against a copy of register_node with no lock, where both callers must succeed: that proves the
//    scenario can fail.
//
// Prints one PASS/FAIL line per check and exits 0 (all pass), 1 (any check fails) or 2 (could not
// run: Docker, the Supabase CLI, the stack, a migration or the fixture failed). CI does not run it; the
// PR records the local run and its exit status.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { MIN_CONFIDENCE } from '../../src/lib/confidence.js'
import { listMigrationFiles, applyFiles } from './apply-migrations.mjs'
import { MIGRATIONS, ROLES } from './baseline-proof.mjs'
import { runChecks } from './insight-lockdown-check.mjs'
import { connect } from './pg.mjs'
import { startStack } from './local-stack.mjs'

const MIGRATION = '20261228_node_registration_guardrails.sql'
const NODES = 20, HIDDEN = 10, DETECTIONS = 500_000, ACI_LOGS = 200_000, SPECIES = 200
const RUNS = 15
const MAX_GROWTH_MS = 10
const HOLD_MS = 500 // how long the second caller must still be waiting
const LOCK_WAIT_MS = 5000 // upper bound on the poll that looks for it waiting

const nodeId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const HIDDEN_IDS = Array.from({ length: HIDDEN }, (_, i) => nodeId(i + 1))
const PAGE_NODE = nodeId(NODES) // stays visible, so its page has rows in both measurements

// ── The queries the site sends ───────────────────────────────────────────────
// PostgREST's SQL for each supabase-js call, as pg_stat_statements on a local stack shows it, with
// literals for its parameters. It wraps every read in pgrst_source, turns an embed into a lateral join,
// and caps a read, and an embed inside one, at 1,000 rows (its max-rows setting).
const postgrest = (select) => `with pgrst_source as (${select})
  select null::bigint as total_result_set, pg_catalog.count(_postgrest_t) as page_total,
         coalesce(json_agg(_postgrest_t), '[]') as body,
         nullif(current_setting('response.headers', true), '') as response_headers,
         nullif(current_setting('response.status', true), '') as response_status, '' as response_inserted
  from (select * from pgrst_source) _postgrest_t`
const SPECIES_EMBED = `left join lateral (
    select species_1.guild, species_1.migratory_status, species_1.indicator_status, species_1.sensitivity_flag
    from public.species as species_1 where species_1.id = public.detections.species_id
    limit 1000 offset 0
  ) as detections_species_1 on true`
const NOT_QUARANTINED = `(public.detections.range_status is null or public.detections.range_status <> 'quarantined')`
const CONFIDENT = `public.detections.confidence >= ${MIN_CONFIDENCE}`

// `rows` is what each returns [before, after] the migration, given the fixture.
const QUERIES = [
  // src/lib/mapSections.js todayQueries().detections
  { name: 'map feed', rows: [50, 50], sql: postgrest(`
    select public.detections.*, row_to_json(detections_species_1.*)::jsonb as species
    from public.detections ${SPECIES_EMBED}
    where ${NOT_QUARANTINED} and ${CONFIDENT}
    order by public.detections.detected_at desc limit 50 offset 0`) },
  // src/lib/mapSections.js todayQueries().nodes
  { name: 'map nodes', rows: [NODES, NODES - HIDDEN], sql: postgrest(`
    select public.nodes.*, coalesce(nodes_detections_1.nodes_detections_1, '[]') as detections
    from public.nodes inner join lateral (
      select json_agg(nodes_detections_1)::jsonb as nodes_detections_1
      from (
        select detections_1.id from public.detections as detections_1
        where detections_1.range_status = 'plausible' and detections_1.node_id = public.nodes.id
        limit 1 offset 0
      ) as nodes_detections_1
    ) as nodes_detections_1 on nodes_detections_1 is not null
    limit 1000 offset 0`) },
  // src/pages/NodePage.jsx fetchData(), detections
  { name: 'node page detections', rows: [30, 30], sql: postgrest(`
    select public.detections.*, row_to_json(detections_species_1.*)::jsonb as species
    from public.detections ${SPECIES_EMBED}
    where ${NOT_QUARANTINED} and public.detections.node_id = '${PAGE_NODE}' and ${CONFIDENT}
    order by public.detections.detected_at desc limit 30 offset 0`) },
  // src/pages/NodePage.jsx, all-time species names (it asks for 5,000 and gets the 1,000-row cap)
  { name: 'node page species names', rows: [1000, 1000], sql: postgrest(`
    select public.detections.species_name from public.detections
    where ${NOT_QUARANTINED} and public.detections.node_id = '${PAGE_NODE}' and ${CONFIDENT}
    limit 1000 offset 0`) },
  // src/pages/NodePage.jsx fetchData(), aci_logs
  { name: 'node page aci_logs', rows: [24, 24], sql: postgrest(`
    select public.aci_logs.* from public.aci_logs
    where public.aci_logs.node_id = '${PAGE_NODE}'
    order by public.aci_logs.recorded_at desc limit 24 offset 0`) },
]

// api/_report/payload.js detectionRows(), 100 pages into the largest node's year.
const REPORT_NODES = [300_000, 170_000, 30_000] // detections per node, over 300 days
const daysAgo = (days) => new Date(Date.now() - days * 86400_000).toISOString()
const REPORT_QUERY = { name: 'long report page', rows: [1000, 1000], sql: postgrest(`
    select public.detections.species_name, public.detections.confidence, public.detections.detected_at
    from public.detections
    where ${NOT_QUARANTINED} and public.detections.node_id = '${nodeId(1)}' and ${CONFIDENT}
      and public.detections.detected_at >= '${daysAgo(365)}' and public.detections.detected_at < '${daysAgo(0)}'
    order by public.detections.detected_at asc limit 1000 offset 100000`) }

// ── Reading a plan (EXPLAIN's JSON) ──────────────────────────────────────────
export function planNodes(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(planNodes)]
}

export function scans(plan) {
  return planNodes(plan).filter((n) => / Scan$/.test(n['Node Type']) && (n['Index Name'] || n['Relation Name']))
    .map((n) => [n['Node Type'], n['Index Name'], n['Relation Name'] && `on ${n['Relation Name']}`].filter(Boolean).join(' '))
}

export function indexesUsed(plan) {
  return [...new Set(planNodes(plan).map((n) => n['Index Name']).filter(Boolean))].sort()
}

// The plan's node types, outermost first, without the InitPlans that the policies add.
export function planShape(plan) {
  return [plan['Node Type'], ...(plan.Plans ?? []).filter((p) => p['Parent Relationship'] !== 'InitPlan').flatMap(planShape)]
}

// What is wrong with how the plan calls hidden_node_ids(), as a list. It must be the output of an
// InitPlan that ran once. Any other node that mentions it, in Filter, Index Cond, Output or any other
// property, may call it once per row.
export function hiddenCallProblems(plan) {
  const problems = []
  let initPlans = 0
  for (const node of planNodes(plan)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'Plans' || !JSON.stringify(value).includes('hidden_node_ids')) continue
      if (key === 'Output' && node['Parent Relationship'] === 'InitPlan') {
        initPlans++
        if (node['Actual Loops'] !== 1) problems.push(`${node['Subplan Name']} ran ${node['Actual Loops']} times`)
      } else problems.push(`hidden_node_ids in ${key} of ${node['Node Type']}`)
    }
  }
  if (initPlans === 0) problems.push('no InitPlan calls hidden_node_ids')
  return problems
}

export function median(values) {
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// ── Fixture and measurement ──────────────────────────────────────────────────
async function prepare(q) {
  // Autovacuum off, so nothing but the migration changes between the two measurements.
  for (const t of ['nodes', 'species', 'detections', 'aci_logs']) await q(`alter table public.${t} set (autovacuum_enabled = false)`)
  await q(`insert into public.species (common_name, scientific_name, guild, migratory_status, indicator_status)
           select 'Check Wren ' || n, 'Checkus wrenus' || n, 'omnivore', 'resident', 'none' from generate_series(1, ${SPECIES}) n`)
}

// Replaces every node and everything that hangs off one.
async function seedNodes(q, count) {
  await q('truncate public.nodes cascade')
  await q(`insert into public.nodes (id, name, location, habitat_type, created_at)
           select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Check node ' || n,
                  st_setsrid(st_makepoint(-110 - n * 0.1, 32), 4326), 'desert', now() - interval '90 days'
           from generate_series(1, $1) n`, [count])
}

async function seedReport(q) {
  await seedNodes(q, REPORT_NODES.length)
  await q('alter table public.detections disable trigger user')
  const each = REPORT_NODES.map((rows, i) =>
    `select '${nodeId(i + 1)}'::uuid as node_id, g, now() - interval '300 days' * (1 - g / ${rows}.0) as at from generate_series(1, ${rows}) g`)
  await q(`insert into public.detections (node_id, species_id, species_name, raw_label, detected_at, confidence, range_status)
           select x.node_id, s.id, s.common_name, s.common_name || '_' || s.scientific_name, x.at, 0.9, 'plausible'
           from (${each.join(' union all ')}) x
           join (select *, row_number() over (order by id) - 1 as i from public.species where common_name like 'Check Wren %') s
             on s.i = x.g % ${SPECIES}
           order by x.at`)
  await q('alter table public.detections enable trigger user')
}

async function seed(q) {
  await seedNodes(q, NODES)
  // Oldest first, as rows really arrive. The nodes take turns, so each has rows across all 60 days.
  await q('alter table public.detections disable trigger user')
  await q(`insert into public.detections (node_id, species_id, species_name, raw_label, detected_at, confidence, range_status)
           select ('00000000-0000-4000-8000-' || lpad((g % ${NODES} + 1)::text, 12, '0'))::uuid, s.id, s.common_name,
                  s.common_name || '_' || s.scientific_name, now() - interval '60 days' * (1 - g / ${DETECTIONS}.0), 0.9, 'plausible'
           from generate_series(1, ${DETECTIONS}) g
           join (select *, row_number() over (order by id) - 1 as i from public.species where common_name like 'Check Wren %') s
             on s.i = (g / ${NODES}) % ${SPECIES}
           order by g`)
  await q('alter table public.detections enable trigger user')
  await q(`insert into public.aci_logs (node_id, recorded_at, aci_score)
           select ('00000000-0000-4000-8000-' || lpad((g % ${NODES} + 1)::text, 12, '0'))::uuid,
                  now() - interval '60 days' * (1 - g / ${ACI_LOGS}.0), 100 + g % 50
           from generate_series(1, ${ACI_LOGS}) g order by g`)
}

// Planning time counts too: the policies add to it, and a visitor waits for both.
async function measure(q, sql) {
  await q('BEGIN')
  try {
    await q('set local role anon')
    const { rows } = await q(sql)
    const runs = []
    for (let i = 0; i <= RUNS; i++) {
      const r = await q(`explain (analyze, verbose, format json) ${sql}`)
      if (i > 0) runs.push(r.rows[0]['QUERY PLAN'][0]) // run 0 is the warm-up
    }
    return {
      rows: Number(rows[0].page_total),
      ms: median(runs.map((r) => r['Planning Time'] + r['Execution Time'])),
      plans: runs.map((r) => r.Plan),
    }
  } finally { await q('ROLLBACK') }
}

async function measureAll(q, queries) {
  await q('analyze')
  const results = []
  for (const { sql } of queries) results.push(await measure(q, sql))
  return results
}

const unique = (list) => [...new Set(list)]
const allIndexes = (m) => unique(m.plans.flatMap(indexesUsed)).sort().join(', ') || 'none'
const allShapes = (m) => unique(m.plans.map((p) => planShape(p).join(' < '))).join(' | or | ')
const allScans = (m) => unique(m.plans.map((p) => scans(p).join('; '))).join(' | or | ')

function speedChecks(queries, before, after) {
  return queries.flatMap(({ name, rows }, i) => {
    const [b, a] = [before[i], after[i]]
    return [
      [`${name}: returns ${rows[0]} rows before and ${rows[1]} after`, () =>
        (b.rows === rows[0] && a.rows === rows[1]) || `got ${b.rows} and ${a.rows}`],
      [`${name}: uses the same indexes`, () => allIndexes(b) === allIndexes(a) || `before: ${allIndexes(b)}; after: ${allIndexes(a)}`],
      [`${name}: hidden_node_ids runs once, in an InitPlan`, () => {
        const problems = unique(a.plans.flatMap(hiddenCallProblems))
        return problems.length === 0 || problems.join('; ')
      }],
      [`${name}: median grows by at most ${MAX_GROWTH_MS} ms`, () =>
        a.ms - b.ms <= MAX_GROWTH_MS || `${b.ms.toFixed(2)} ms before, ${a.ms.toFixed(2)} ms after`],
    ]
  })
}

const shapeCheck = (b, a) => [`${REPORT_QUERY.name}: keeps the same plan`, () =>
  allShapes(b) === allShapes(a) || `before: ${allShapes(b)}; after: ${allShapes(a)}`]

// ── Concurrency ──────────────────────────────────────────────────────────────
const REGISTER = 'public.register_node(uuid, uuid, text, text, double precision, double precision, double precision, text, text, jsonb)'
const LOCK_LINE = /^ *perform pg_advisory_xact_lock\(hashtext\('magora\.node_registration'\)\);\n/gm

export function withoutLock(definition) {
  if ((definition.match(LOCK_LINE) ?? []).length !== 1) throw new Error('register_node: expected exactly one lock line')
  return definition.replace(LOCK_LINE, '')
}

// `first`, `second` and `watch` are three connections' query functions. Returns whether the second caller
// was seen waiting for the first and still was HOLD_MS after it called, the two answers, and the number
// of rows added. `recent` nodes already exist; `sameOwner` says whether one account owns everything.
async function twoCallers({ first, second, watch }, { recent, sameOwner }) {
  const one = async (sql, params) => (await watch(sql, params)).rows[0]
  const user = async () => {
    const id = randomUUID()
    await watch('insert into auth.users (id, email) values ($1, $2)', [id, `${id}@registration-check.invalid`])
    return id
  }
  const count = async () => (await one('select count(*)::int as n from public.nodes')).n
  const register = async (q, node, owner) => (await q(
    `select ${REGISTER.split('(')[0]}($1, $2, 'Check new node', 'rpi-5', 32.2, -110.9, 800, 'm', 'desert', null) as code`, [node, owner])).rows[0].code

  const owners = [await user()]
  owners.push(sameOwner ? owners[0] : await user())
  const nodes = [await user(), await user()]
  await watch(`insert into public.nodes (owner_id, name, created_at)
               select $1, 'Check recent node', now() - interval '1 hour' from generate_series(1, $2)`, [sameOwner ? owners[0] : null, recent])
  const before = await count()
  const pid = async (q) => (await q('select pg_backend_pid() as pid')).rows[0].pid
  const pids = [await pid(first), await pid(second)]
  const isWaiting = async () => (await one(
    `select coalesce(wait_event_type = 'Lock' and $2 = any(pg_blocking_pids(pid)), false) as v from pg_stat_activity where pid = $1`, [pids[1], pids[0]])).v
  try {
    // As provision-node does it: service_role.
    for (const q of [first, second]) {
      await q('BEGIN')
      await q(`set local statement_timeout = '20s'`)
      await q('set local role service_role')
    }
    const answers = [await register(first, nodes[0], owners[0])]
    const calledAt = Date.now()
    let settled = false
    const call = register(second, nodes[1], owners[1]).then((code) => ({ code }), (error) => ({ error })).finally(() => { settled = true })
    // Without the lock the second caller answers at once, and that ends either loop.
    let waited = false
    while (!waited && !settled && Date.now() - calledAt < LOCK_WAIT_MS) {
      waited = await isWaiting()
      if (!waited) await sleep(20)
    }
    while (waited && Date.now() - calledAt <= HOLD_MS) await sleep(20)
    if (waited) waited = await isWaiting() && !settled
    await first('COMMIT')
    const { code, error } = await call
    if (error) throw error
    answers.push(code)
    await second('COMMIT')
    return { waited, answers, added: await count() - before }
  } finally {
    // After a failure: the first caller's rollback also frees the second.
    for (const q of [first, second]) await q('ROLLBACK')
    await watch(`delete from public.nodes where created_at > now() - interval '2 days'`)
  }
}

const SCENARIOS = [
  { code: 'account_limit', recent: 4, sameOwner: true },
  { code: 'daily_limit', recent: 19, sameOwner: false },
]

function concurrencyChecks(sessions) {
  const { watch } = sessions
  const current = async () => (await watch(
    `select pg_get_functiondef(p.oid) as def, p.proacl::text as acl from pg_proc p where p.oid = $1::regprocedure`, [REGISTER])).rows[0]
  const same = (got, want) => JSON.stringify(got) === JSON.stringify(want)
  let real
  return [
    ...SCENARIOS.map((s) => [`one place left, two callers (${s.code}): the second waits and is refused`, async () => {
      const got = await twoCallers(sessions, s)
      return same(got, { waited: true, answers: [null, s.code], added: 1 }) || JSON.stringify(got)
    }]),
    ...SCENARIOS.map((s) => [`the same scenario without the lock (${s.code}): both callers succeed`, async () => {
      const before = await current()
      real ??= before
      if (!same(before, real)) return 'register_node was not the real function'
      let got
      await watch(withoutLock(real.def))
      try { got = await twoCallers(sessions, s) } finally { await watch(real.def) }
      return same(got, { waited: false, answers: [null, null], added: 2 }) || JSON.stringify(got)
    }]),
    ['register_node is the real function again', async () => (real !== undefined && same(await current(), real)) || 'its definition or grants differ'],
  ]
}

async function main() {
  const files = listMigrationFiles(MIGRATIONS)
  const at = files.findIndex((f) => basename(f) === MIGRATION)
  if (at < 0) throw new Error(`${MIGRATION} not found`)
  let stack
  try {
    stack = startStack({ projectId: 'magora-registration-check' })
  } catch (e) {
    console.error(`node-registration-check: could not start the local stack: ${e.message}`)
    return 2
  }
  const clients = []
  const open = async () => {
    const env = { MAGORA_REGISTRATION_CHECK_DB_URL: stack.dbUrl }
    const client = await connect('MAGORA_REGISTRATION_CHECK_DB_URL', { writeTarget: 'local', localPorts: [stack.port], env })
    client.on('error', () => {}) // a lost connection also fails the next query, which reports it
    clients.push(client)
    return client
  }
  try {
    const migrator = await open()
    await applyFiles(migrator, [ROLES, ...files.slice(0, at)])
    console.log(`node-registration-check: applied roles.sql and the ${at} migrations before ${MIGRATION}`)

    // Fresh sessions: a file's session settings must not shape the checks. One session does both measurements.
    const [db, first, second] = [await open(), await open(), await open()]
    const query = (client) => (sql, params) => client.query(sql, params)
    const q = query(db)
    await prepare(q)
    await seedReport(q)
    const [reportBefore] = await measureAll(q, [REPORT_QUERY])
    await seed(q)
    console.log(`node-registration-check: seeded ${NODES} nodes, ${DETECTIONS} detections and ${ACI_LOGS} aci_logs`)
    const before = await measureAll(q, QUERIES)
    await applyFiles(migrator, [files[at]])
    for (const id of HIDDEN_IDS) await q(`select public.hide_node($1, 'speed check')`, [id])
    const after = await measureAll(q, QUERIES)
    await seedReport(q) // also empties hidden_nodes
    const [reportAfter] = await measureAll(q, [REPORT_QUERY])
    if ((await q('select 1 from public.hidden_nodes')).rowCount > 0) throw new Error('the report shape must have nothing hidden')

    const all = [...QUERIES, REPORT_QUERY]
    before.push(reportBefore)
    after.push(reportAfter)
    console.log(`node-registration-check: medians of ${RUNS} runs as anon, planning plus execution; after = ${MIGRATION} applied and ${HIDDEN} nodes hidden (none for ${REPORT_QUERY.name})`)
    all.forEach(({ name }, i) => {
      console.log(`  ${name}: ${before[i].ms.toFixed(2)} ms before, ${after[i].ms.toFixed(2)} ms after`)
      console.log(`    before: ${allScans(before[i])}`)
      console.log(`    after:  ${allScans(after[i])}`)
    })

    const sessions = { first: query(first), second: query(second), watch: q }
    const failed = await runChecks([...speedChecks(all, before, after), shapeCheck(reportBefore, reportAfter), ...concurrencyChecks(sessions)], { q })
    console.log(`node-registration-check: ${failed === 0 ? 'all checks passed' : `${failed} check(s) failed`}`)
    return failed === 0 ? 0 : 1
  } catch (e) {
    console.error(`node-registration-check: could not run: ${e.message}`)
    return 2
  } finally {
    for (const client of clients) { try { await client.end() } catch { /* already closed */ } }
    stack.stop()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => { process.exitCode = code }, (e) => {
    console.error(`node-registration-check: ${e.message}`)
    process.exitCode = 2
  })
}
