// Tests for scripts/db/spatial-ref-sys-grants-check.mjs (no database; `one` is faked).
// Run: node scripts/db/spatial-ref-sys-grants-check.test.mjs
import { checks, main, WRITE_PRIVILEGES, ROLES } from './spatial-ref-sys-grants-check.mjs'
import { runChecks } from './insight-lockdown-check.mjs'

let pass = 0, fail = 0
const ok = (n, c, extra = '') => { if (c) { pass++ } else { fail++; console.log('  FAIL', n, extra) } }

const fakeOne = (state) => async (sql, params = []) => {
  if (/has_table_privilege/.test(sql)) return { v: state.held.has(`${params[0]}:${params[1]}`) }
  if (/spatial_ref_sys/.test(sql) && /srid\s*=\s*4326/.test(sql)) return { n: state.srid4326 }
  throw new Error(`unexpected query: ${sql}`)
}
const silent = () => {}
const run = async (state, log = silent) => runChecks(checks({ one: fakeOne(state) }), { log })

const base = () => ({ held: new Set(['anon:SELECT', 'authenticated:SELECT']), srid4326: 1 })

ok('all clear -> 0 failures', (await run(base())) === 0)

{
  const s = base(); s.held.add('anon:TRUNCATE')
  const lines = []
  const n = await run(s, (l) => { lines[lines.length] = l })
  ok('a held write privilege fails -> 1', n === 1, String(n))
  ok('a held write privilege is named', lines.some((l) => l.startsWith('FAIL') && l.includes('anon TRUNCATE')), JSON.stringify(lines))
}

{
  // PostgreSQL 17 adds MAINTAIN (VACUUM, ANALYZE, REINDEX, LOCK TABLE); production holds it.
  const s = base(); s.held.add('authenticated:MAINTAIN')
  const lines = []
  const n = await run(s, (l) => { lines[lines.length] = l })
  ok('a held MAINTAIN fails -> 1', n === 1, String(n))
  ok('a held MAINTAIN is named', lines.some((l) => l.startsWith('FAIL') && l.includes('authenticated MAINTAIN')), JSON.stringify(lines))
}

{
  // A server older than PostgreSQL 17 rejects MAINTAIN (22023). That pair must not hide the others.
  const s = base(); s.held.add('anon:INSERT'); s.held.add('authenticated:DELETE')
  const inner = fakeOne(s)
  const one = async (sql, params = []) => {
    if (params[1] === 'MAINTAIN') throw Object.assign(new Error('unrecognized privilege type: "MAINTAIN"'), { code: '22023' })
    return inner(sql, params)
  }
  const lines = []
  const n = await runChecks(checks({ one }), { log: (l) => { lines[lines.length] = l } })
  const first = lines.find((l) => l.includes('hold no write privilege')) ?? ''
  ok('MAINTAIN unsupported -> only the first check fails', n === 1, `${n} ${JSON.stringify(lines)}`)
  ok('MAINTAIN unsupported -> other held pairs still listed',
    first.startsWith('FAIL') && first.includes('anon INSERT') && first.includes('authenticated DELETE'), first)
  ok('MAINTAIN unsupported -> each MAINTAIN pair named as unverified with its code',
    first.includes('anon MAINTAIN (query failed: 22023)') && first.includes('authenticated MAINTAIN (query failed: 22023)'), first)
  ok('MAINTAIN unsupported -> the error message is not printed', !first.includes('unrecognized'), first)
}

ok('missing SELECT fails', (await run({ held: new Set(['anon:SELECT']), srid4326: 1 })) === 1)
ok('missing SRID 4326 fails', (await run({ ...base(), srid4326: 0 })) === 1)
ok('a throwing query is a FAIL, not a crash',
  (await runChecks(checks({ one: async () => { throw new Error('boom') } }), { log: silent })) === 3)
ok('WRITE_PRIVILEGES', JSON.stringify(WRITE_PRIVILEGES) === JSON.stringify(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES', 'MAINTAIN']))
ok('ROLES', JSON.stringify(ROLES) === JSON.stringify(['anon', 'authenticated']))

// main(): drives the real connect() in scripts/db/pg.mjs with a fake pg Client, capturing console.
const SECRET = 'sekret-pw-123'
const HOST = 'db.example.invalid'
const ENV = { TEST_DB_URL: `postgresql://u:${SECRET}@${HOST}:5432/postgres` }
async function captured(fn) {
  const out = [], { log, error } = console
  console.log = (...a) => { out[out.length] = a.join(' ') }
  console.error = (...a) => { out[out.length] = a.join(' ') }
  try { return { code: await fn(), out } } finally { console.log = log; console.error = error }
}
function fakeClient(state, { connectError } = {}) {
  const queries = []
  let ended = 0
  class Client {
    async connect() { if (connectError) throw connectError }
    async query(sql, params) {
      queries[queries.length] = sql
      if (/^SET /.test(sql)) return { rows: [] }
      return { rows: [await fakeOne(state)(sql, params)] }
    }
    async end() { ended++ }
  }
  return { Client, queries, ended: () => ended }
}

{
  const r = await captured(() => main([]))
  ok('main: no --db-url-env -> exit 2', r.code === 2, String(r.code))
  ok('main: no --db-url-env -> usage line', r.out.some((l) => l.startsWith('usage:')), JSON.stringify(r.out))
}
{
  const f = fakeClient(base())
  const r = await captured(() => main(['--db-url-env', 'TEST_DB_URL'], { env: ENV, Client: f.Client }))
  ok('main: all clear -> exit 0', r.code === 0, `${r.code} ${JSON.stringify(r.out)}`)
  ok('main: sets the session read-only before any check query',
    f.queries[0] === 'SET default_transaction_read_only = on' && f.queries.length > 1, JSON.stringify(f.queries))
  ok('main: closes the client', f.ended() === 1)
}
{
  const s = base(); s.held.add('authenticated:INSERT')
  const r = await captured(() => main(['--db-url-env', 'TEST_DB_URL'], { env: ENV, Client: fakeClient(s).Client }))
  ok('main: a held write privilege -> exit 1', r.code === 1, String(r.code))
}
{
  // A driver error that carries the URL and host, as a real one can.
  const e = Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST} ${ENV.TEST_DB_URL}`), { code: 'ENOTFOUND' })
  const r = await captured(() => main(['--db-url-env', 'TEST_DB_URL'], { env: ENV, Client: fakeClient(base(), { connectError: e }).Client }))
  ok('main: connect failure -> exit 2', r.code === 2, String(r.code))
  ok('main: connect failure prints one line, no stack', r.out.length === 1 && !/\n\s+at /.test(r.out[0]), JSON.stringify(r.out))
  ok('main: connect failure never prints the URL, password or host',
    r.out.every((l) => !l.includes(SECRET) && !l.includes(HOST) && !l.includes('postgresql://')), JSON.stringify(r.out))
}
{
  const r = await captured(() => main(['--db-url-env', 'UNSET_DB_URL'], { env: {} }))
  ok('main: unset env var -> exit 2', r.code === 2, String(r.code))
}

console.log(`spatial-ref-sys-grants-check.test: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
