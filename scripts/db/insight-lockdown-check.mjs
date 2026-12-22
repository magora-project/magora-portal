// Database check for supabase/migrations/20261221_insight_write_lockdown.sql (spec
// docs/superpowers/specs/2026-11-23-insight-write-lockdown-design.md §3.5, §6 "Database
// integration test"). On its own throwaway local Supabase stack it applies roles.sql and every repo
// migration in order (a full replay cannot be undone, so this is not an *.itest.mjs sharing the
// `npm run test:db` stack), then checks the revokes and the insight guards. Every mutation runs in a
// transaction that is rolled back.
//
//   node scripts/db/insight-lockdown-check.mjs
//
// Prints one PASS/FAIL line per check and exits 0 (all pass), 1 (any check fails) or 2 (could not
// run: Docker, the Supabase CLI, the stack or a migration failed). CI does not run it; the PR
// records the local run and its exit status.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listMigrationFiles, applyFiles } from './apply-migrations.mjs'
import { MIGRATIONS, ROLES } from './baseline-proof.mjs'
import { connect } from './pg.mjs'
import { startStack } from './local-stack.mjs'

// The end state after every migration: 20261221_insight_write_lockdown locks the three insight
// setters, and 20261221_function_execute_grants locks claim_node_insights and set_species_taxonomy.
export const SIGNATURES = [
  'public.set_detection_insight(uuid, text)',
  'public.set_session_insight(uuid, text)',
  'public.set_node_detection_insight(uuid, text)',
  'public.claim_node_insights(int)',
  'public.set_species_taxonomy(uuid, text, text, text)',
]

const LAT = 32.2, LON = -110.9

// The operator audit files, loaded from disk so the checks test the committed SQL.
const AUDIT = new URL('../audit/', import.meta.url)
const readAudit = (name) => readFileSync(new URL(name, AUDIT), 'utf8')
const EDIT_TABLE = /^( *tbl text := ).*(-- EDIT 1.*)$/m
const EDIT_IDS = /^( *ids uuid\[\] := ).*(-- EDIT 2.*)$/m

// Fill the null template's two marked lines. The template's own `begin;` and `commit;` cannot run
// inside the check's transaction (`commit;` would end it), so they become a savepoint and its
// release: a raise leaves the savepoint unreleased and the caller rolls back to it. The `do` block,
// the count guard and the update are the committed text, unchanged.
export function fillNullTemplate(sql, table, ids) {
  for (const re of [EDIT_TABLE, EDIT_IDS]) if (!re.test(sql)) throw new Error(`insight-null.sql: marked line ${re} not found`)
  const list = ids.map((i) => `'${i}'`).join(', ')
  const out = sql
    .replace(EDIT_TABLE, `$1'${table}'; $2`)
    .replace(EDIT_IDS, `$1array[${list}]::uuid[]; $2`)
    .replace(/^begin;$/m, 'savepoint null_template;')
    .replace(/^commit;$/m, 'release savepoint null_template;')
  if (!out.includes('savepoint null_template;') || !out.includes('release savepoint null_template;')) throw new Error('insight-null.sql: begin;/commit; lines not found')
  return out
}

// The checks. `tx(fn)` runs fn inside BEGIN ... ROLLBACK; `as(role, sub, fn)` runs fn as a client
// role with request.jwt.claims set, as PostgREST does, and resets the role after.
export function checks({ q, one }) {
  const tx = async (fn) => {
    await q('BEGIN')
    try { return await fn() } finally { await q('ROLLBACK') }
  }
  const as = async (role, sub, fn) => {
    await q(`set local role ${role}`)
    await q(`select set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', $2::text)::text, true)`, [sub, role])
    // After an error the transaction is aborted and `reset role` would fail too, hiding the real
    // error; the caller's ROLLBACK undoes `set local role` anyway.
    try { return await fn() } finally { try { await q('reset role') } catch { /* transaction aborted */ } }
  }
  const user = async () => {
    const id = randomUUID()
    await q(`insert into auth.users (id, email) values ($1, $2)`, [id, `${id}@insight-check.invalid`])
    return id
  }
  const node = async () => {
    // "nodes insert own detections" checks auth.uid() = node_id: a node signs in as itself.
    const id = randomUUID()
    await q(`insert into public.nodes (id, name) values ($1, 'insight-check node')`, [id])
    return id
  }
  const privilege = (role, sig) => one(`select has_function_privilege($1, $2, 'execute') as v`, [role, sig]).then((r) => r.v)

  return [
    ['anon and authenticated cannot execute any of the five', async () => {
      const held = []
      for (const sig of SIGNATURES) for (const role of ['anon', 'authenticated']) if (await privilege(role, sig)) held.push(`${role} ${sig}`)
      return held.length === 0 || `still executable: ${held.join('; ')}`
    }],
    ['service_role still executes all five', async () => {
      const missing = []
      for (const sig of SIGNATURES) if (!(await privilege('service_role', sig))) missing.push(sig)
      return missing.length === 0 || `not executable: ${missing.join('; ')}`
    }],
    ["no function's ACL grants PUBLIC", async () => {
      const bad = []
      for (const sig of SIGNATURES) {
        const r = await one(`select p.proacl is null as null_acl,
                                    exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as public_grant
                               from pg_proc p where p.oid = $1::regprocedure`, [sig])
        if (r.null_acl) bad.push(`${sig}: null ACL (default grants PUBLIC)`)
        else if (r.public_grant) bad.push(`${sig}: PUBLIC holds a privilege`)
      }
      return bad.length === 0 || bad.join('; ')
    }],
    ['an owner insert with insight stores null and the row is written (mobile_detections)', () => tx(async () => {
      const owner = await user()
      // The 20261206 insert policy requires insight is null: the guard (BEFORE) must null it first.
      const r = await as('authenticated', owner, () => q(
        `insert into public.mobile_detections (user_id, lat, lon, status, published, insight)
         values ($1, $2, $3, 'pending', false, 'client text') returning id`, [owner, LAT, LON]))
      if (r.rowCount !== 1) return `inserted ${r.rowCount} rows`
      const row = await one(`select insight from public.mobile_detections where id = $1`, [r.rows[0].id])
      return row?.insight === null || `stored insight ${JSON.stringify(row?.insight)}`
    })],
    ['an owner insert with insight stores null and the row is written (listen_sessions)', () => tx(async () => {
      const owner = await user()
      const r = await as('authenticated', owner, () => q(
        `insert into public.listen_sessions (user_id, insight) values ($1, 'client text') returning id`, [owner]))
      if (r.rowCount !== 1) return `inserted ${r.rowCount} rows`
      const row = await one(`select insight from public.listen_sessions where id = $1`, [r.rows[0].id])
      return row?.insight === null || `stored insight ${JSON.stringify(row?.insight)}`
    })],
    ['an owner update of insight leaves it unchanged', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.listen_sessions (id, user_id, insight, published) values ($1, $2, 'server text', false)`, [id, owner])
      const r = await as('authenticated', owner, () => q(
        `update public.listen_sessions set insight = 'client text', habitat_type = 'forest' where id = $1`, [id]))
      if (r.rowCount !== 1) return `updated ${r.rowCount} rows`
      const row = await one(`select insight, habitat_type from public.listen_sessions where id = $1`, [id])
      return (row.insight === 'server text' && row.habitat_type === 'forest') || `insight ${JSON.stringify(row.insight)}, habitat_type ${JSON.stringify(row.habitat_type)}`
    })],
    ['a node insert with insight and insight_requested_at stores both null', () => tx(async () => {
      const n = await node()
      const r = await as('authenticated', n, () => q(
        `insert into public.detections (node_id, species_name, raw_label, confidence, insight, insight_requested_at)
         values ($1, 'Insight Check Wren', 'Insightus checkus', 0.9, 'client text', now()) returning id`, [n]))
      if (r.rowCount !== 1) return `inserted ${r.rowCount} rows`
      const row = await one(`select insight, insight_requested_at from public.detections where id = $1`, [r.rows[0].id])
      return (row.insight === null && row.insight_requested_at === null) || `insight ${JSON.stringify(row.insight)}, insight_requested_at ${row.insight_requested_at}`
    })],
    // No current grant or policy lets a client update insight on mobile_detections (20261206 revoked
    // the column) or on detections (no client UPDATE policy). The guard is the second line: these two
    // checks open such a path inside the rolled-back transaction, so the guard alone is what keeps
    // the old values.
    ['an owner update of insight leaves it unchanged (mobile_detections, column opened)', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published, insight)
               values ($1, $2, $3, $4, 'pending', false, 'server text')`, [id, owner, LAT, LON])
      await q(`grant update (insight) on public.mobile_detections to authenticated`)
      const r = await as('authenticated', owner, () => q(
        `update public.mobile_detections set insight = 'client text', published = true where id = $1`, [id]))
      if (r.rowCount !== 1) return `updated ${r.rowCount} rows`
      const row = await one(`select insight, published from public.mobile_detections where id = $1`, [id])
      return (row.insight === 'server text' && row.published === true) || `insight ${JSON.stringify(row.insight)}, published ${row.published}`
    })],
    ['a node update of insight and insight_requested_at leaves both unchanged (detections, path opened)', () => tx(async () => {
      const n = await node()
      const requested = '2026-01-02T03:04:05.000Z'
      const ins = await q(`insert into public.detections (node_id, species_name, raw_label, confidence, insight, insight_requested_at)
                           values ($1, 'Insight Check Wren', 'Insightus checkus', 0.9, 'server text', $2) returning id`, [n, requested])
      const id = ins.rows[0].id
      await q(`grant update (insight, insight_requested_at, confidence) on public.detections to authenticated`)
      await q(`create policy insight_check_open_update on public.detections for update to authenticated using (true) with check (true)`)
      const r = await as('authenticated', n, () => q(
        `update public.detections set insight = 'client text', insight_requested_at = now(), confidence = 0.5 where id = $1`, [id]))
      if (r.rowCount !== 1) return `updated ${r.rowCount} rows`
      const row = await one(`select insight, insight_requested_at, confidence from public.detections where id = $1`, [id])
      const at = row.insight_requested_at?.toISOString()
      return (row.insight === 'server text' && at === requested && Number(row.confidence) === 0.5)
        || `insight ${JSON.stringify(row.insight)}, insight_requested_at ${at}, confidence ${row.confidence}`
    })],
    ['set_session_insight as service_role still writes', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.listen_sessions (id, user_id) values ($1, $2)`, [id, owner])
      await as('service_role', owner, () => q(`select public.set_session_insight($1, 'server text')`, [id]))
      const row = await one(`select insight from public.listen_sessions where id = $1`, [id])
      return row.insight === 'server text' || `insight ${JSON.stringify(row.insight)}`
    })],
    ['set_node_detection_insight as service_role still writes', () => tx(async () => {
      const n = await node()
      const id = randomUUID()
      await q(`insert into public.detections (id, node_id, species_name, raw_label, confidence) values ($1, $2, 'Insight Check Wren', 'Insightus checkus', 0.9)`, [id, n])
      await as('service_role', n, () => q(`select public.set_node_detection_insight($1, 'server text')`, [id]))
      const row = await one(`select insight from public.detections where id = $1`, [id])
      return row.insight === 'server text' || `insight ${JSON.stringify(row.insight)}`
    })],
    ['claim_node_insights as service_role still sets insight_requested_at', () => tx(async () => {
      const n = await node()
      const id = randomUUID()
      await q(`insert into public.detections (id, node_id, species_name, raw_label, confidence, detected_at) values ($1, $2, 'Insight Check Wren', 'Insightus checkus', 0.9, now())`, [id, n])
      const claimed = await as('service_role', n, () => q(`select * from public.claim_node_insights(20) as id`))
      const row = await one(`select insight_requested_at from public.detections where id = $1`, [id])
      const got = claimed.rows.map((x) => x.id)
      return (got.includes(id) && row.insight_requested_at !== null) || `claimed ${JSON.stringify(got)}; insight_requested_at ${row.insight_requested_at}`
    })],
    ['set_detection_insight as service_role still writes', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published) values ($1, $2, $3, $4, 'pending', false)`, [id, owner, LAT, LON])
      await as('service_role', owner, () => q(`select public.set_detection_insight($1, 'server text')`, [id]))
      const row = await one(`select insight from public.mobile_detections where id = $1`, [id])
      return row.insight === 'server text' || `insight ${JSON.stringify(row.insight)}`
    })],
    ['a direct service_role update of insight still writes', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.listen_sessions (id, user_id) values ($1, $2)`, [id, owner])
      const r = await as('service_role', owner, () => q(`update public.listen_sessions set insight = 'server text' where id = $1`, [id]))
      const row = await one(`select insight from public.listen_sessions where id = $1`, [id])
      return (r.rowCount === 1 && row.insight === 'server text') || `updated ${r.rowCount}; insight ${JSON.stringify(row.insight)}`
    })],
    ['an authenticated caller is refused set_session_insight', () => tx(async () => {
      const owner = await user()
      const id = randomUUID()
      await q(`insert into public.listen_sessions (id, user_id) values ($1, $2)`, [id, owner])
      await q('savepoint call')
      try {
        await as('authenticated', owner, () => q(`select public.set_session_insight($1, 'client text')`, [id]))
        return 'the call succeeded'
      } catch (e) {
        await q('rollback to savepoint call')
        return e.code === '42501' || `failed with ${e.code} ${e.message}`
      }
    })],
    ['the flag query finds planted text', () => tx(async () => {
      const owner = await user()
      // A genuine-shaped insight: three sentences, exactly 300 characters.
      const genuine = [
        'A Cactus Wren called from the mesquite near the dry wash at dawn, a sign of nesting cover close by.',
        'Gambel\'s Quail and Curve-billed Thrasher share this scrub, and both forage on the open ground below.',
        'Recordings at first light usually catch the most species here, before the desert heat sets in fast.',
      ].join(' ')
      if (genuine.length !== 300) throw new Error(`fixture is ${genuine.length} characters, not 300`)
      const texts = {
        genuine,
        http: genuine.replace('dry wash', 'http://spam.example'),
        dash: genuine.replace('dry wash', `dry ${String.fromCharCode(8212)} wash`),
      }
      const ids = {}
      for (const [k, text] of Object.entries(texts)) {
        ids[k] = randomUUID()
        await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published, insight) values ($1, $2, $3, $4, 'pending', false, $5)`, [ids[k], owner, LAT, LON, text])
      }
      const rows = (await q(readAudit('insight-flag.sql'))).rows.filter((r) => Object.values(ids).includes(r.id))
      const got = Object.fromEntries(rows.map((r) => [r.id, r.reasons]))
      const ok = rows.length === 2 && rows.every((r) => r.table_name === 'mobile_detections' && r.excerpt.length <= 200)
        && JSON.stringify(got[ids.http]) === '["http"]' && JSON.stringify(got[ids.dash]) === '["em-dash"]'
      return ok || `flagged ${JSON.stringify(rows)}`
    })],
    ['the null template aborts on a count mismatch', () => tx(async () => {
      const owner = await user()
      const a = randomUUID()
      await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published, insight) values ($1, $2, $3, $4, 'pending', false, 'kept text')`, [a, owner, LAT, LON])
      const template = fillNullTemplate(readAudit('insight-null.sql'), 'mobile_detections', [a, randomUUID()]) // a missing file fails the check
      await q('savepoint tpl')
      let raised = null
      try { await q(template) } catch (e) { raised = e }
      await q('rollback to savepoint tpl')
      const row = await one(`select insight from public.mobile_detections where id = $1`, [a])
      return (raised?.code === 'P0001' && row.insight === 'kept text') || `raised ${raised?.message}; insight ${JSON.stringify(row.insight)}`
    })],
    ['the null template nulls the approved ids', () => tx(async () => {
      const owner = await user()
      const ids = [randomUUID(), randomUUID()]
      for (const id of ids) await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published, insight) values ($1, $2, $3, $4, 'pending', false, 'planted text')`, [id, owner, LAT, LON])
      await q(fillNullTemplate(readAudit('insight-null.sql'), 'mobile_detections', ids))
      const rows = (await q(`select insight from public.mobile_detections where id = any($1::uuid[])`, [ids])).rows
      return (rows.length === 2 && rows.every((r) => r.insight === null)) || `insights ${JSON.stringify(rows)}`
    })],
  ]
}

// Run every check; a thrown error is a FAIL. Returns the number of failures.
export async function runChecks(list, { log = console.log, q } = {}) {
  let failed = 0
  for (const [name, fn] of list) {
    let result
    try { result = await fn() } catch (e) { result = `threw ${e?.code ?? ''} ${e?.message ?? e}` }
    if (result === true) log(`PASS ${name}`)
    else { failed++; log(`FAIL ${name}: ${result}`) }
    // A failed check must not leave a transaction open for the next one.
    if (q) { try { await q('ROLLBACK') } catch { /* none open */ } }
  }
  return failed
}

async function main() {
  const files = listMigrationFiles(MIGRATIONS)
  let stack
  try {
    stack = startStack({ projectId: 'magora-insight-check' })
  } catch (e) {
    console.error(`insight-lockdown-check: could not start the local stack: ${e.message}`)
    return 2
  }
  try {
    const env = { MAGORA_INSIGHT_CHECK_DB_URL: stack.dbUrl }
    const target = { writeTarget: 'local', localPorts: [stack.port], env }
    let client
    try {
      client = await connect('MAGORA_INSIGHT_CHECK_DB_URL', target)
      await applyFiles(client, [ROLES, ...files])
      await client.end()
    } catch (e) {
      try { await client?.end() } catch { /* already closed */ }
      console.error(`insight-lockdown-check: could not apply the migrations: ${e.message}`)
      return 2
    }
    console.log(`insight-lockdown-check: applied roles.sql and ${files.length} migrations (${basename(files[0])} .. ${basename(files.at(-1))})`)
    // A fresh session: a file's session settings must not shape the checks.
    const db = await connect('MAGORA_INSIGHT_CHECK_DB_URL', target)
    try {
      const q = (sql, params) => db.query(sql, params)
      const one = async (sql, params) => (await q(sql, params)).rows[0]
      const failed = await runChecks(checks({ q, one }), { q })
      console.log(`insight-lockdown-check: ${failed === 0 ? 'all checks passed' : `${failed} check(s) failed`}`)
      return failed === 0 ? 0 : 1
    } finally { await db.end() }
  } finally {
    stack.stop()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => { process.exitCode = code }, (e) => {
    console.error(`insight-lockdown-check: ${e.message}`)
    process.exitCode = 2
  })
}
