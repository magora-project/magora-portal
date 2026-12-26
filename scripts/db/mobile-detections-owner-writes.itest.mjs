// Integration test for supabase/migrations/20261206_mobile_detections_owner_writes.sql (spec
// docs/superpowers/specs/2026-12-06-mobile-detections-owner-writes-design.md). Run by `npm run test:db`
// against a throwaway local stack. Everything runs in ONE transaction that ends in ROLLBACK: roles.sql,
// the baseline and every migration are applied inside it, each check runs under a savepoint, and
// nothing survives the itest, on success or failure.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { connect } from './pg.mjs'
import { listMigrationFiles, transactionLayout } from './apply-migrations.mjs'
import { MIGRATIONS, ROLES } from './baseline-proof.mjs'

let pass = 0, fail = 0
const ok = (n, c, extra = '') => { if (c) { pass++ } else { fail++; console.log('  FAIL', n, extra) } }

const port = Number(process.env.MAGORA_LOCAL_DB_PORT)
const client = await connect('MAGORA_LOCAL_DB_URL', { writeTarget: 'local', localPorts: [port] })
const q = (sql, params) => client.query(sql, params)

const O = randomUUID(), X = randomUUID()
const A = randomUUID(), B = randomUUID()
const Q = randomUUID(), P = randomUUID()
const LAT = 32.2, LON = -110.9
const ROLLBACK_FILE = join(MIGRATIONS, 'rollbacks', '20261206_mobile_detections_owner_writes.rollback.sql')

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
const policyDenied = (err) => err?.code === '42501' && /row-level security/.test(err.message)
const detail = (r) => (r.err ? `${r.err.code} ${r.err.message}` : `succeeded, ${r.res?.rowCount} row(s)`)
const one = async (sql, params) => (await q(sql, params)).rows[0]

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
  for (const path of listMigrationFiles(MIGRATIONS)) {
    let sql = readFileSync(path, 'utf8')
    const { own, problem } = transactionLayout(sql)
    if (problem) { ok(`${basename(path)}: transaction layout`, false, problem); layoutFailed = true; break }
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

  // Fixtures, as postgres.
  await q(`insert into auth.users (id, email) values ($1, 'o@itest.invalid'), ($2, 'x@itest.invalid')`, [O, X])
  await q(`insert into public.species (id, common_name, scientific_name, ebird_code) values ($1, 'Itest Allowed', 'Itestus allowedus', 'itesta1'), ($2, 'Itest Implausible', 'Itestus implausibilis', 'itestb1')`, [A, B])
  await q(`select public.replace_range_cell(public.range_cell_key($1::float8, $2::float8), 0::smallint, array[$3::uuid], 'itest')`, [LAT, LON, A])
  const speciesB = JSON.stringify([{ common_name: 'Itest Implausible', scientific_name: 'Itestus implausibilis', confidence: 0.9 }])
  await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, species, published) values ($1, $2, $3, $4, 'complete', $5::jsonb, false)`, [Q, O, LAT, LON, speciesB])
  await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published) values ($1, $2, $3, $4, 'pending', false)`, [P, O, LAT, LON])
  ok('fixture: Q is quarantined', (await one(`select range_status from public.mobile_detections where id = $1`, [Q])).range_status === 'quarantined')

  const rowOf = (id) => one(`select * from public.mobile_detections where id = $1`, [id])

  await check('owner can publish', async () => {
    const r = await asRole('authenticated', O, () => attempt(`update public.mobile_detections set published = true where id = $1`, [P]))
    ok('owner can publish', !r.err && r.res.rowCount === 1, detail(r))
  })

  const writes = [
    ["range_status = 'plausible'", []], ['range_checked_at = now()', []], ["status = 'complete'", []],
    ["species = '[]'", []], ["insight = 'x'", []], ['user_id = $2', [X]], ['lat = 0', []],
  ]
  for (const [setClause, extra] of writes) {
    await check(`owner cannot write ${setClause}`, async () => {
      const r = await asRole('authenticated', O, () => attempt(`update public.mobile_detections set ${setClause} where id = $1`, [P, ...extra]))
      ok(`owner cannot write ${setClause}`, privilegeDenied(r.err), detail(r))
    })
  }

  await check('published quarantined row stays hidden', async () => {
    const r = await asRole('authenticated', O, () => attempt(`update public.mobile_detections set published = true where id = $1`, [Q]))
    ok('owner publishes Q', !r.err && r.res.rowCount === 1, detail(r))
    const row = await rowOf(Q)
    ok('Q is published and still quarantined', row.published === true && row.range_status === 'quarantined', `${row.published} ${row.range_status}`)
    const hidden = await q(`select 1 from public.public_mobile_detections where id = $1`, [Q])
    ok('Q is absent from public_mobile_detections', hidden.rowCount === 0)
  })

  const ins = (cols) => {
    const names = Object.keys(cols)
    return [`insert into public.mobile_detections (user_id, lat, lon, ${names.join(', ')}) values ($1, $2, $3, ${names.map((_, i) => `$${i + 4}`).join(', ')})`, [O, LAT, LON, ...Object.values(cols)]]
  }
  await check('pending insert passes', async () => {
    const r = await asRole('authenticated', O, () => attempt(...ins({ status: 'pending', published: false })))
    ok('pending insert passes', !r.err && r.res.rowCount === 1, detail(r))
  })
  await check('insert without published passes', async () => {
    const r = await asRole('authenticated', O, () => attempt(...ins({ status: 'pending' })))
    ok('insert without published passes', !r.err && r.res.rowCount === 1, detail(r))
  })
  for (const [label, cols] of [
    ["status = 'complete'", { status: 'complete' }], ["species = '[]'", { status: 'pending', species: '[]' }],
    ['published = true', { status: 'pending', published: true }],
  ]) {
    await check(`insert ${label} refused`, async () => {
      const r = await asRole('authenticated', O, () => attempt(...ins(cols)))
      ok(`insert ${label} refused`, policyDenied(r.err), detail(r))
    })
  }
  // 20261221_insight_write_lockdown: the guard_insight trigger nulls a client's insight before
  // this policy is checked, so the insert passes and the text is dropped.
  await check("insert insight = 'x' stores null", async () => {
    const [sql, params] = ins({ status: 'pending', insight: 'x' })
    const r = await asRole('authenticated', O, () => attempt(`${sql} returning insight`, params))
    ok("insert insight = 'x' passes", !r.err && r.res.rowCount === 1, detail(r))
    ok("insert insight = 'x' stores null", r.res?.rows[0]?.insight === null, JSON.stringify(r.res?.rows[0]))
  })

  await check('owner delete still works', async () => {
    const r = await asRole('authenticated', O, () => attempt(`delete from public.mobile_detections where id = $1`, [P]))
    ok('owner delete still works', !r.err && r.res.rowCount === 1, detail(r))
  })

  // 20261221_insight_write_lockdown: only service_role may execute set_detection_insight.
  await check('set_detection_insight still writes', async () => {
    const r = await asRole('service_role', O, () => attempt(`select public.set_detection_insight($1, 'hi')`, [P]))
    ok('set_detection_insight runs', !r.err, detail(r))
    ok('set_detection_insight still writes', (await rowOf(P)).insight === 'hi')
  })
  await check('set_detection_insight refused to authenticated', async () => {
    const r = await asRole('authenticated', O, () => attempt(`select public.set_detection_insight($1, 'hi')`, [P]))
    ok('set_detection_insight refused to authenticated', privilegeDenied(r.err), detail(r))
  })

  await check('service-role range_status recomputed', async () => {
    const r = await asRole('service_role', O, () => attempt(`update public.mobile_detections set range_status = 'plausible' where id = $1`, [Q]))
    ok('service-role update runs', !r.err && r.res.rowCount === 1, detail(r))
    const row = await rowOf(Q)
    ok('service-role range_status recomputed', row.range_status === 'quarantined', row.range_status)
  })

  await check('service-role inference update gates', async () => {
    const r = await asRole('service_role', O, () => attempt(`update public.mobile_detections set status = 'complete', species = $2::jsonb where id = $1`, [P, speciesB]))
    ok('service-role inference update runs', !r.err && r.res.rowCount === 1, detail(r))
    ok('service-role inference update gates', (await rowOf(P)).range_status === 'quarantined')
  })

  const tzRows = [
    ['"abc"', '{"tz_offset":"abc"}', null], ['"1.5"', '{"tz_offset":"1.5"}', null], ['"9999"', '{"tz_offset":"9999"}', null],
    ['"99999999999"', '{"tz_offset":"99999999999"}', null], ['{}', '{}', null], ['SQL null', null, null],
    ['"-420"', '{"tz_offset":"-420"}', -420], ['number 420', '{"tz_offset":420}', 420],
  ]
  const insertTz = async (label, json) => {
    const id = randomUUID()
    await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, published, device_info) values ($1, $2, $3, $4, 'complete', true, $5::jsonb)`, [id, O, LAT, LON, json])
    return id
  }
  for (const [label, json, want] of tzRows) {
    await check(`tz_offset ${label}`, async () => {
      const id = await insertTz(label, json)
      const r = await attempt(`select tz_offset from public.public_mobile_detections where id = $1`, [id])
      ok(`tz_offset ${label}`, !r.err && r.res.rowCount === 1 && r.res.rows[0].tz_offset === want, `${detail(r)} ${r.res ? JSON.stringify(r.res.rows) : ''}`)
    })
  }
  await check('tz_offset: every row evaluates', async () => {
    for (const [label, json] of tzRows) await insertTz(label, json)
    const r = await asRole('anon', O, () => attempt('select tz_offset from public.public_mobile_detections'))
    ok('tz_offset: every row evaluates', !r.err && r.res.rowCount >= tzRows.length, detail(r))
  })

  // Species resolution matches scripts/range-backfill.mjs (spec §3.3.1).
  const insertSpecies = async (arr) => {
    const id = randomUUID()
    await q(`insert into public.mobile_detections (id, user_id, lat, lon, status, species, published) values ($1, $2, $3, $4, 'pending', $5::jsonb, false)`, [id, O, LAT, LON, JSON.stringify(arr)])
    return id
  }
  const BSCI = 'Itestus implausibilis', BCOM = 'Itest Implausible'
  for (const [name, el] of [
    ['case-mismatched scientific name quarantines', { scientific_name: `  ${BSCI.toUpperCase()}  `, common_name: 'zz-nomatch', confidence: 0.9 }],
    ['case-mismatched common name quarantines', { scientific_name: 'zz-nomatch', common_name: `  ${BCOM.toUpperCase()}  `, confidence: 0.9 }],
  ]) {
    await check(name, async () => {
      const id = await insertSpecies([el])
      ok(`${name}: pending row is quarantined`, (await rowOf(id)).range_status === 'quarantined', (await rowOf(id)).range_status)
      await q(`update public.mobile_detections set status = 'complete' where id = $1`, [id])
      const r = await asRole('authenticated', O, () => attempt(`update public.mobile_detections set published = true where id = $1`, [id]))
      ok(`${name}: owner publishes`, !r.err && r.res.rowCount === 1, detail(r))
      const row = await rowOf(id)
      ok(`${name}: stays quarantined`, row.published === true && row.range_status === 'quarantined', `${row.published} ${row.range_status}`)
      ok(`${name}: absent from public view`, (await q(`select 1 from public.public_mobile_detections where id = $1`, [id])).rowCount === 0)
    })
  }
  await check('tie picks the first element', async () => {
    const eb = { scientific_name: BSCI, common_name: BCOM, confidence: 0.5 }
    const ea = { scientific_name: 'Itestus allowedus', common_name: 'Itest Allowed', confidence: 0.5 }
    const ba = await insertSpecies([eb, ea])
    const ab = await insertSpecies([ea, eb])
    ok('tie [B, A] reads quarantined', (await rowOf(ba)).range_status === 'quarantined', (await rowOf(ba)).range_status)
    ok('tie [A, B] reads plausible', (await rowOf(ab)).range_status === 'plausible', (await rowOf(ab)).range_status)
  })
  await check('species_name_key', async () => {
    ok('species_name_key(null) is null', (await one(`select public.species_name_key(null) as v`)).v === null)
    ok('species_name_key trims and lowercases', (await one(`select public.species_name_key(E'\\t Foo Bar \\n') as v`)).v === 'foo bar')
  })

  // Last: the rollback's changes are rolled back with the rest.
  await check('rollback restores old behaviour', async () => {
    let sql
    try { sql = readFileSync(ROLLBACK_FILE, 'utf8') } catch (e) { ok('rollback restores old behaviour: rollback file exists', false, e.message); return }
    ok('rollback has no transaction control', !transactionLayout(sql).own)
    await q(sql)
    const a = await asRole('authenticated', O, () => attempt(`update public.mobile_detections set range_status = 'plausible' where id = $1`, [Q]))
    ok('rollback: owner can write range_status', !a.err && a.res.rowCount === 1, detail(a))
    ok('rollback: Q.range_status is plausible', (await rowOf(Q)).range_status === 'plausible')
    const b = await asRole('authenticated', O, () => attempt(...ins({ status: 'complete' })))
    ok('rollback: owner can insert a complete row', !b.err && b.res.rowCount === 1, detail(b))
    await insertTz('abc', '{"tz_offset":"abc"}')
    const c = await attempt('select tz_offset from public.public_mobile_detections')
    ok('rollback: view fails on a bad tz_offset with 22P02', c.err?.code === '22P02', detail(c))
    const mm = await insertSpecies([{ scientific_name: `  ${BSCI.toUpperCase()}  `, common_name: 'zz-nomatch', confidence: 0.9 }])
    ok('rollback: case-mismatched name reads unchecked', (await rowOf(mm)).range_status === 'unchecked', (await rowOf(mm)).range_status)
    ok('rollback: species_name_key is gone', (await one(`select to_regprocedure('public.species_name_key(text)') as v`)).v === null)
  })
} catch (e) {
  fail++
  console.log('  FAIL itest aborted:', e.code ?? '', e.message)
} finally {
  try { await q('ROLLBACK') } catch (e) { fail++; console.log('  FAIL rollback', e.message) }
  await client.end()
}

console.log(`mobile-detections-owner-writes itest: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
