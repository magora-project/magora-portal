// Static test for supabase/migrations/20261221_insight_write_lockdown.sql and its rollback (spec
// docs/superpowers/specs/2026-11-23-insight-write-lockdown-design.md §3.5, §6 item 9). Reads both
// files as text: comments, literals and dollar-quoted bodies are blanked (sql-lex.mjs) before any
// statement is matched, so a commented-out statement does not count.
// Run: node --test scripts/db/insight-lockdown-migration.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIGRATIONS } from './baseline-proof.mjs'
import { codeOnly } from './sql-lex.mjs'

const STEM = '20261221_insight_write_lockdown'
const MIGRATION = join(MIGRATIONS, `${STEM}.sql`)
const ROLLBACK = join(MIGRATIONS, 'rollbacks', `${STEM}.rollback.sql`)

const SIGNATURES = [
  'set_detection_insight(uuid,text)',
  'set_session_insight(uuid,text)',
  'set_node_detection_insight(uuid,text)',
]
// claim_node_insights and set_species_taxonomy are made service_role only by
// 20261221_function_execute_grants, which also removes PUBLIC from all of these.
const CLIENT_ROLES = ['anon', 'authenticated', 'public']
const GUARDS = [
  ['mobile_detections', 'guard_listen_insight'],
  ['listen_sessions', 'guard_listen_insight'],
  ['detections', 'guard_detection_insight'],
]

// Statements of the file's code, lower-cased, whitespace collapsed to one space, none around ( or ,
// and none before ). A space after ) is kept: `(uuid, text) from` becomes `(uuid,text) from`.
function statements(path) {
  return codeOnly(readFileSync(path, 'utf8'))
    .split(';')
    .map((s) => s.toLowerCase().replace(/\s+/g, ' ').replace(/\s*([(,])\s*/g, '$1').replace(/ \)/g, ')').trim())
    .filter(Boolean)
}

// { sig, roles } for every `grant|revoke execute on function public.<sig> to|from <roles>`.
function executeStatements(stmts, verb) {
  const re = verb === 'grant'
    ? /^grant execute on function public\.(\w+\([^)]*\)) to (.+)$/
    : /^revoke execute on function public\.(\w+\([^)]*\)) from (.+)$/
  return stmts.map((s) => s.match(re)).filter(Boolean).map((m) => ({ sig: m[1], roles: new Set(m[2].split(',')) }))
}

const hasAll = (set, roles) => roles.every((r) => set.has(r))

test('each of the three insight functions is revoked from anon, authenticated and public', () => {
  const revokes = executeStatements(statements(MIGRATION), 'revoke')
  for (const sig of SIGNATURES) {
    assert.ok(revokes.some((r) => r.sig === sig && hasAll(r.roles, CLIENT_ROLES)), `no revoke of ${sig} from ${CLIENT_ROLES.join(', ')}`)
  }
})

test('each is granted to service_role only', () => {
  const stmts = statements(MIGRATION)
  const grants = executeStatements(stmts, 'grant')
  for (const sig of SIGNATURES) {
    assert.ok(grants.some((g) => g.sig === sig && g.roles.size === 1 && g.roles.has('service_role')), `no grant of ${sig} to service_role`)
  }
  // No grant of any kind may name a client role (`to anon`, `to public`, ... or in a list).
  for (const s of stmts.filter((x) => /^grant\b/.test(x))) {
    const to = s.split(/ to /).slice(1).join(' to ')
    const named = to.split(/[ ,]/).filter((w) => CLIENT_ROLES.includes(w))
    assert.deepEqual(named, [], `a grant names a client role: ${s}`)
  }
})

test('each table has a before insert or update insight guard', () => {
  const stmts = statements(MIGRATION)
  for (const [table, fn] of GUARDS) {
    const want = `create trigger guard_insight before insert or update on public.${table} for each row execute function public.${fn}()`
    assert.ok(stmts.includes(want), `missing: ${want}`)
  }
})

test('the guard functions are not security definer and pin search_path', () => {
  const stmts = statements(MIGRATION)
  for (const fn of ['guard_listen_insight', 'guard_detection_insight']) {
    const defs = stmts.filter((s) => s.startsWith(`create or replace function public.${fn}()`) || s.startsWith(`create function public.${fn}()`))
    assert.equal(defs.length, 1, `${fn}: expected one definition, found ${defs.length}`)
    const [def] = defs
    assert.ok(!/\bsecurity definer\b/.test(def), `${fn} is security definer`)
    assert.ok(/\bset search_path = public\b/.test(def), `${fn} does not set search_path = public`)
    assert.ok(/\breturns trigger\b/.test(def), `${fn} does not return trigger`)
    assert.ok(/\blanguage plpgsql\b/.test(def), `${fn} is not plpgsql`)
    // No later statement may turn it into a definer.
    assert.ok(!stmts.some((s) => s.startsWith(`alter function public.${fn}`)), `${fn} is altered`)
  }
})

test('the rollback restores the grants and says it reopens the hole', () => {
  const stmts = statements(ROLLBACK)
  const grants = executeStatements(stmts, 'grant')
  for (const sig of SIGNATURES) {
    assert.ok(grants.some((g) => g.sig === sig && hasAll(g.roles, ['anon', 'authenticated'])), `rollback does not grant ${sig} to anon, authenticated`)
  }
  // PUBLIC belongs to 20261221_function_execute_grants and its rollback, not to this one.
  assert.ok(!grants.some((g) => g.roles.has('public')), 'rollback grants PUBLIC')
  for (const [table] of GUARDS) {
    assert.ok(stmts.some((s) => new RegExp(`^drop trigger (if exists )?guard_insight on public\\.${table}$`).test(s)), `rollback does not drop guard_insight on ${table}`)
  }
  for (const fn of ['guard_listen_insight', 'guard_detection_insight']) {
    assert.ok(stmts.some((s) => new RegExp(`^drop function (if exists )?public\\.${fn}\\(\\)$`).test(s)), `rollback does not drop ${fn}`)
  }
  assert.match(readFileSync(ROLLBACK, 'utf8'), /\breopens\b/i)
})
