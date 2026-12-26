// Read-only check of the table privileges on public.spatial_ref_sys (a PostGIS table): anon and
// authenticated must hold no write privilege, must still read it, and SRID 4326 must be present.
// The write privileges include MAINTAIN, which exists from PostgreSQL 17; on an older server its
// has_table_privilege query errors, and the first check FAILs naming each such pair as unverified,
// still listing every other held pair.
//
//   node scripts/db/spatial-ref-sys-grants-check.mjs --db-url-env NAME
//
// Connects read-only (scripts/db/pg.mjs), prints one PASS/FAIL line per check and a summary line, and
// exits 0 (all pass), 1 (any check fails) or 2 (usage error or could not connect). Never prints the URL.
import { pathToFileURL } from 'node:url'
import { connect } from './pg.mjs'
import { runChecks } from './insight-lockdown-check.mjs'

export const WRITE_PRIVILEGES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES', 'MAINTAIN']
export const ROLES = ['anon', 'authenticated']

const HAS_PRIV = "select has_table_privilege($1, 'public.spatial_ref_sys', $2) as v"

// `one(sql, params)` resolves to the first row. Each fn returns true, or a string naming the failure.
export function checks({ one }) {
  const held = async (role, priv) => (await one(HAS_PRIV, [role, priv])).v === true
  return [
    ['anon and authenticated hold no write privilege on public.spatial_ref_sys', async () => {
      const bad = []
      // A pair whose query fails is listed as unverified (by error code only) and the loop goes on,
      // so one unsupported privilege cannot hide the pairs after it.
      for (const role of ROLES) for (const priv of WRITE_PRIVILEGES) {
        try {
          if (await held(role, priv)) bad.push(`${role} ${priv}`)
        } catch (e) {
          bad.push(`${role} ${priv} (query failed: ${e?.code ?? 'no code'})`)
        }
      }
      return bad.length === 0 ? true : `held: ${bad.join(', ')}`
    }],
    ['anon and authenticated can still read public.spatial_ref_sys', async () => {
      const missing = []
      for (const role of ROLES) if (!(await held(role, 'SELECT'))) missing.push(role)
      return missing.length === 0 ? true : `no SELECT for: ${missing.join(', ')}`
    }],
    ['SRID 4326 is present', async () => {
      const { n } = await one('select count(*)::int as n from public.spatial_ref_sys where srid = 4326', [])
      return n === 1 ? true : `expected 1 row with srid 4326, found ${n}`
    }],
  ]
}

function argValue(argv, name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

// `env` and `Client` pass through to connect() so tests can drive the real connection path with a
// fake driver; the CLI uses process.env and pg.Client.
export async function main(argv, { env, Client } = {}) {
  const envName = argValue(argv, '--db-url-env')
  if (!envName) { console.error('usage: spatial-ref-sys-grants-check --db-url-env <NAME>'); return 2 }
  let client
  try {
    client = await connect(envName, { readOnly: true, ...(env && { env }), ...(Client && { Client }) })
  } catch (e) {
    console.error(`spatial-ref-sys-grants-check: ${e.message}`)
    return 2
  }
  try {
    const one = async (sql, params) => (await client.query(sql, params)).rows[0]
    const failed = await runChecks(checks({ one }), { log: console.log })
    console.log(`spatial-ref-sys-grants-check: ${failed === 0 ? 'all checks passed' : `${failed} check(s) failed`}`)
    return failed === 0 ? 0 : 1
  } finally {
    await client.end()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (e) => {
    console.error(`spatial-ref-sys-grants-check: ${e.message}`)
    process.exitCode = 2
  })
}
