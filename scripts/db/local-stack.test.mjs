// Unit test for scripts/db/local-stack.mjs: ports, makeWorkspace, stackCleanup (no Docker needed).
// Run: node scripts/db/local-stack.test.mjs
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PORT_BASES, makeWorkspace, pickPorts, portsFree, stackCleanup } from './local-stack.mjs'

let pass = 0, fail = 0
const ok = (n, c, extra = '') => { if (c) { pass++ } else { fail++; console.log('  FAIL', n, extra) } }

const projectIdOf = (work) => /^project_id = "([^"]*)"$/m.exec(readFileSync(join(work, 'supabase', 'config.toml'), 'utf8'))?.[1]

const a = makeWorkspace({ projectId: 'magora-itest' })
const b = makeWorkspace({ projectId: 'magora-itest' })
try {
  const ida = projectIdOf(a), idb = projectIdOf(b)
  ok('project_id keeps the caller\'s prefix', /^magora-itest-[0-9a-f]{8}$/.test(ida ?? ''), ida)
  ok('two runs with the same prefix get different project_ids (no shared containers)', ida !== undefined && ida !== idb, `${ida} ${idb}`)
  const repoId = /^project_id = "([^"]*)"$/m.exec(readFileSync(new URL('../../supabase/config.toml', import.meta.url), 'utf8'))?.[1]
  ok('the workspace does not carry the repo\'s (production) project_id', ida !== repoId && !(ida ?? '').includes(repoId ?? '\0'))
} finally {
  rmSync(a, { recursive: true, force: true })
  rmSync(b, { recursive: true, force: true })
}

// Ports: the CLI's defaults when free, else the next range, and never a guess.
{
  const first = pickPorts({ free: () => true })
  ok('the default ports come first', first.api === 54321 && first.db === 54322 && first.shadow === 54320, JSON.stringify(first))
  let checked = []
  const second = pickPorts({ free: (ports) => { checked = ports; return !ports.includes(54322) } })
  ok('a range with one busy port is skipped whole', second.db === PORT_BASES[1] + 2 && Object.values(second).every((p) => p >= PORT_BASES[1] && p < PORT_BASES[1] + 100), JSON.stringify(second))
  ok('every port of the range is checked', checked.length === 8 && Object.values(second).every((p) => checked.includes(p)), checked.join())
  let msg = null
  try { pickPorts({ free: () => false }) } catch (e) { msg = e.message }
  ok('no free range is an error', msg?.includes('no free port range'), msg)

  const work = makeWorkspace({ projectId: 'magora-itest', ports: second })
  try {
    const config = readFileSync(join(work, 'supabase', 'config.toml'), 'utf8')
    ok('the workspace config sets the chosen ports', config.includes(`[api]\nport = ${second.api}\n`) && config.includes(`[db]\nport = ${second.db}\nshadow_port = ${second.shadow}\n`))
    ok('the workspace config keeps the repo\'s settings', config.includes('[functions.provision-node]'))
  } finally { rmSync(work, { recursive: true, force: true }) }

  for (const host of ['127.0.0.1', '::1', undefined]) {
    const server = createServer().listen(0, host)
    try {
      await once(server, 'listening')
    } catch (e) {
      // A computer without IPv6 has no such address to listen on. Anything else is a failure.
      if (host !== '::1' || !['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code)) throw e
      console.log(`skipped: no IPv6 on this computer (${e.code})`)
      continue
    }
    const { port } = server.address()
    ok(`a port with a listener on ${host ?? 'every address'} is busy`, portsFree([port]) === false)
    server.close()
    await once(server, 'close')
    ok(`the same port is free once ${host ?? 'every address'} is closed`, portsFree([port]) === true)
  }
}

// stackCleanup: an interrupt stops the stack once and exits 130; later paths do nothing.
{
  const proc = new EventEmitter()
  const exits = []
  proc.exit = (code) => exits.push(code)
  let stops = 0
  const work = mkdtempSync(join(tmpdir(), 'magora-stack-test-'))
  const cleanup = stackCleanup(work, { stop: () => { stops++ }, proc })
  ok('handlers registered for SIGINT, SIGTERM and exit', proc.listenerCount('SIGINT') === 1 && proc.listenerCount('SIGTERM') === 1 && proc.listenerCount('exit') === 1)
  proc.emit('SIGINT')
  ok('SIGINT stops the stack, removes the workspace and exits 130', stops === 1 && !existsSync(work) && exits.join() === '130')
  ok('handlers removed after cleanup', proc.listenerCount('SIGINT') === 0 && proc.listenerCount('SIGTERM') === 0 && proc.listenerCount('exit') === 0)
  cleanup()
  proc.emit('exit')
  ok('cleanup runs once', stops === 1)
}
{
  const proc = new EventEmitter()
  proc.exit = () => {}
  let stops = 0
  const work = mkdtempSync(join(tmpdir(), 'magora-stack-test-'))
  const cleanup = stackCleanup(work, { stop: () => { stops++ }, proc })
  cleanup()
  proc.emit('SIGTERM')
  ok('a normal stop() unregisters the handlers; a later signal does not stop again', stops === 1 && proc.listenerCount('SIGTERM') === 0)
}
{
  const proc = new EventEmitter()
  proc.exit = () => {}
  let calls = 0
  const work = mkdtempSync(join(tmpdir(), 'magora-stack-test-'))
  const cleanup = stackCleanup(work, { stop: () => { if (++calls === 1) throw new Error('docker busy') }, proc })
  let msg = null
  try { cleanup() } catch (e) { msg = e.message }
  ok('a failed stop is reported, naming the kept workspace', msg?.includes('could not stop') && msg.includes(work) && msg.includes('docker busy'))
  ok('after a failed stop the workspace and handlers stay', existsSync(work) && proc.listenerCount('SIGINT') === 1 && proc.listenerCount('exit') === 1)
  cleanup()
  ok('a retry stops the stack, removes the workspace and the handlers', calls === 2 && !existsSync(work) && proc.listenerCount('exit') === 0)
}

console.log(`local-stack: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
