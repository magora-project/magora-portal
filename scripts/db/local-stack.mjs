// A throwaway local Supabase stack for itests and the baseline proof (Spec 2 plan Tasks 8, 10–12).
// The stack runs from a temp workspace holding a copy of supabase/config.toml and an EMPTY
// migrations directory, so `supabase start` applies nothing from this repo: the repo's migrations
// assume the pre-history schema that only the baseline (Task 12) provides.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
// Containers the catalog work never needs. Postgres, GoTrue (auth schema), storage-api (storage
// schema), realtime and PostgREST stay up so their schemas match a hosted project's.
const EXCLUDE = ['studio', 'imgproxy', 'logflare', 'vector', 'edge-runtime', 'mailpit', 'supavisor', 'postgres-meta']

function run(args, { capture = false } = {}) {
  const r = spawnSync('supabase', args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
  if (r.error) throw new Error(`supabase ${args[0]}: failed to launch (${r.error.code ?? r.error.message})`)
  if (r.status !== 0) throw new Error(`supabase ${args[0]}: exited ${r.status ?? r.signal}`)
  return r.stdout
}

// Every port a stack may bind, as an offset from its range's base. 54320 gives the CLI's defaults,
// apart from the inspector port (8083 by default).
export const PORT_BASES = [54320, 56320, 57320, 58320, 59320]
const PORT_OFFSETS = { shadow: 0, api: 1, db: 2, studio: 3, inbucket: 4, analytics: 7, pooler: 9, inspector: 10 }

// Runs in a child process, because startStack is synchronous. A port is free when nothing answers on
// either loopback address and it can be bound. The connection is tried first: on macOS a wildcard
// bind can succeed beside another program's loopback listener.
const PROBE = `
const net = require('node:net')
const answers = (port, host) => new Promise((done) => {
  const s = net.connect({ port, host })
  s.setTimeout(1000, () => { s.destroy(); done(true) })
  s.on('connect', () => { s.destroy(); done(true) })
  s.on('error', () => done(false))
})
const binds = (port) => new Promise((done) => {
  const s = net.createServer()
  s.on('error', () => done(false))
  s.listen(port, () => s.close(() => done(true)))
})
;(async () => {
  for (const port of process.argv.slice(1).map(Number)) {
    if (await answers(port, '127.0.0.1') || await answers(port, '::1') || !(await binds(port))) process.exit(3)
  }
})()
`
export function portsFree(ports) {
  const r = spawnSync(process.execPath, ['-e', PROBE, ...ports.map(String)], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (r.status === 0) return true
  if (r.status === 3) return false
  throw new Error(`could not probe local ports (${r.error?.code ?? r.status ?? r.signal})`)
}

// The first range with every port free, so a stack another project left running does not block this
// one. Two starts at the same moment can still pick the same range; the later one then fails.
export function pickPorts({ free = portsFree } = {}) {
  for (const base of PORT_BASES) {
    const ports = Object.fromEntries(Object.entries(PORT_OFFSETS).map(([name, offset]) => [name, base + offset]))
    if (free(Object.values(ports))) return ports
  }
  throw new Error(`no free port range for a local stack (tried ${PORT_BASES.join(', ')})`)
}

const portConfig = (p) => `
[api]
port = ${p.api}
[db]
port = ${p.db}
shadow_port = ${p.shadow}
[db.pooler]
port = ${p.pooler}
[studio]
port = ${p.studio}
[inbucket]
port = ${p.inbucket}
[analytics]
port = ${p.analytics}
[edge_runtime]
inspector_port = ${p.inspector}
`

// The project_id names the stack's containers, so it is made unique per run: two runs (from two
// worktrees, say) never share containers, and one run's `stop --no-backup` cannot stop the other's
// database. With `ports` (from pickPorts) the workspace's config sets every port.
export function makeWorkspace({ projectId = 'magora-local', ports } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'magora-stack-'))
  mkdirSync(join(work, 'supabase', 'migrations'), { recursive: true })
  const config = readFileSync(join(REPO, 'supabase', 'config.toml'), 'utf8')
  if (ports && /^\[(api|db|db\.pooler|studio|inbucket|local_smtp|analytics|edge_runtime)\]/m.test(config)) {
    throw new Error('supabase/config.toml now has a section portConfig writes; merge the two in scripts/db/local-stack.mjs')
  }
  // The repo's project_id is production's ref; it only names containers, but a local stack should
  // not carry it.
  const unique = `${projectId}-${randomBytes(4).toString('hex')}`
  writeFileSync(join(work, 'supabase', 'config.toml'), config.replace(/^project_id = .*$/m, `project_id = "${unique}"`) + (ports ? portConfig(ports) : ''))
  return work
}

// Stops the stack and removes its workspace, once: the caller's stop(), a failed start, an
// interrupt (Ctrl-C or SIGTERM) and process exit all lead here. Without the interrupt path, Node's
// default SIGINT exit skips every finally block and leaves the containers holding the ports.
export function stackCleanup(work, { stop = () => run(['stop', '--workdir', work, '--no-backup']), proc = process } = {}) {
  let done = false
  const handlers = {}
  // A failed stop() leaves everything in place (the workspace holds the stack's unique config, which
  // `supabase stop --workdir` needs) and the handlers registered, so a later call can retry; only a
  // successful stop marks cleanup done.
  const cleanup = () => {
    if (done) return
    try { stop() } catch (e) { throw new Error(`could not stop the local stack; its workspace is kept at ${work}: ${e?.message ?? e}`, { cause: e }) }
    done = true
    for (const [event, h] of Object.entries(handlers)) proc.removeListener(event, h)
    rmSync(work, { recursive: true, force: true })
  }
  for (const sig of ['SIGINT', 'SIGTERM']) {
    handlers[sig] = () => {
      try { cleanup() } catch { /* already reported by the CLI */ }
      proc.exit(128 + constants.signals[sig])
    }
  }
  handlers.exit = () => { try { cleanup() } catch { /* exiting anyway */ } }
  for (const [event, h] of Object.entries(handlers)) proc.on(event, h)
  return cleanup
}

export function startStack({ projectId } = {}) {
  const ports = pickPorts()
  const work = makeWorkspace({ projectId, ports })
  const cleanup = stackCleanup(work)
  try {
    // `supabase start` ends by printing the stack's keys on stdout. They are the CLI's fixed local
    // demo keys, but nothing here prints keys, so stdout is captured and dropped.
    run(['start', '--workdir', work, '-x', EXCLUDE.join(',')], { capture: true })
    const status = JSON.parse(run(['status', '--workdir', work, '-o', 'json'], { capture: true }))
    const dbUrl = status.DB_URL
    const port = Number(new URL(dbUrl).port)
    if (port !== ports.db) throw new Error(`supabase status reports DB port ${port}, expected ${ports.db}`)
    return { work, dbUrl, port, stop: cleanup }
  } catch (e) {
    try { cleanup() } catch { /* not started */ }
    throw e
  }
}
