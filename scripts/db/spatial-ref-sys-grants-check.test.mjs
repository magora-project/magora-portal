// Tests for scripts/db/spatial-ref-sys-grants-check.mjs (no database; `one` is faked).
// Run: node scripts/db/spatial-ref-sys-grants-check.test.mjs
import { checks, WRITE_PRIVILEGES, ROLES } from './spatial-ref-sys-grants-check.mjs'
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

ok('missing SELECT fails', (await run({ held: new Set(['anon:SELECT']), srid4326: 1 })) === 1)
ok('missing SRID 4326 fails', (await run({ ...base(), srid4326: 0 })) === 1)
ok('a throwing query is a FAIL, not a crash',
  (await runChecks(checks({ one: async () => { throw new Error('boom') } }), { log: silent })) === 3)
ok('WRITE_PRIVILEGES', JSON.stringify(WRITE_PRIVILEGES) === JSON.stringify(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']))
ok('ROLES', JSON.stringify(ROLES) === JSON.stringify(['anon', 'authenticated']))

console.log(`spatial-ref-sys-grants-check.test: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
