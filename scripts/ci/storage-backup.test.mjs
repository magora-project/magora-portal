// Executes the "Copy and check every bucket" step of .github/workflows/storage-backup.yml with a stub
// `rclone` on PATH, so the test runs the exact script the workflow runs, with no network. It pins how
// the completion marker is written, read back and refused (spec
// docs/superpowers/specs/2026-12-27-storage-backup-marker-design.md §4.2).
// Where it runs: the step runs only on ubuntu, so on Windows only the text cases run.
// Run: node scripts/ci/storage-backup.test.mjs
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

let pass = 0, fail = 0
const ok = (n, c) => { if (c === true) { pass++ } else { fail++; console.log('  FAIL', n) } }
const done = () => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0) }

// One step's env text and dedented script, bounded to that step. CRLF is normalised first.
export function extractStep(yaml, name) {
  const y = yaml.replace(/\r\n/g, '\n')
  const start = y.indexOf(`      - name: ${name}\n`)
  if (start < 0) return null
  const next = y.indexOf('\n      - ', start + 1)
  const step = next < 0 ? y.slice(start) : y.slice(start, next + 1)
  const m = step.match(/\n {8}env:\n([\s\S]*?)\n {8}run: \|\n([\s\S]*)$/)
  return m ? { env: m[1], script: m[2].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n') } : null
}

const STEP = 'Copy and check every bucket'
const yml = readFileSync(new URL('../../.github/workflows/storage-backup.yml', import.meta.url), 'utf8')
const step = extractStep(yml, STEP)
if (!step) { console.log(`  FAIL could not find the "${STEP}" step in storage-backup.yml`); process.exit(1) }

ok('9: the step sets no_head on the r2 remote', /^ {10}RCLONE_CONFIG_R2_NO_HEAD: 'true'$/m.test(step.env))
ok('10: a CRLF checkout yields the same env and script',
  JSON.stringify(extractStep(yml.replace(/\r?\n/g, '\r\n'), STEP)) === JSON.stringify(step))

if (process.platform === 'win32') { console.log('  SKIP script cases: the step runs only on ubuntu'); done() }

// The stub logs each argv, keeps markers as files under $STUB_DIR/complete, and fails where told to.
const STUB = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const { STUB_DIR, STUB_COPY, STUB_CHECK, STUB_MD5, STUB_RCAT, STUB_CAT } = process.env
const argv = process.argv.slice(2), [cmd] = argv, target = argv.find((a) => /^(r2|supabase):/.test(a)) ?? ''
fs.appendFileSync(path.join(STUB_DIR, 'log'), argv.join(' ') + '\\n')
const markers = path.join(STUB_DIR, 'complete'), file = path.join(markers, path.basename(target))
if (cmd === 'lsf' && target === 'supabase:') console.log('b1/\\nb2/')
else if (cmd === 'lsf' && target.endsWith('/complete/')) for (const f of fs.readdirSync(markers)) console.log(f)
else if (cmd === 'lsf' && target.endsWith('/nightly/')) { /* no earlier prefix */ }
else if (cmd === 'md5sum') {
  const side = target.startsWith('r2:') ? 'backup' : 'source'
  const sum = STUB_MD5 === 'no-' + side ? ' '.repeat(32) : STUB_MD5 === 'differs' && side === 'backup' ? 'f'.repeat(32) : '0123456789abcdef0123456789abcdef'
  console.log(sum + '  a.txt')
}
else if (cmd === 'copy') process.exit(STUB_COPY && target === 'supabase:' + STUB_COPY ? 1 : 0)
else if (cmd === 'check') {
  if (STUB_CHECK !== 'no-summary') console.error('NOTICE: ' + (STUB_CHECK === 'fail' ? 1 : 0) + ' differences found')
  if (STUB_CHECK === 'size-only') console.error('NOTICE: 1 hashes could not be checked')
  process.exit(STUB_CHECK === 'fail' ? 1 : 0)
}
else if (cmd === 'rcat') { fs.writeFileSync(file, fs.readFileSync(0)); process.exit(STUB_RCAT === 'fail' ? 1 : 0) }
else if (cmd === 'cat') {
  // The right content with a failing exit, so only the exit status can fail the run.
  if (STUB_CAT === 'fail') { fs.writeSync(1, fs.readFileSync(file)); process.exit(1) }
  if (STUB_CAT === 'empty') process.exit(0)
  process.stdout.write(STUB_CAT === 'other' ? '9999\\n' : fs.readFileSync(file))
} else { console.error('stub: unexpected ' + argv.join(' ')); process.exit(99) }
`

const utcToday = () => new Date().toISOString().slice(0, 10)

function run({ runId = '4242', stub = {}, markerToday = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storage-backup-'))
  try {
    mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'complete'))
    writeFileSync(join(dir, 'bin', 'rclone'), STUB); chmodSync(join(dir, 'bin', 'rclone'), 0o755)
    writeFileSync(join(dir, 'step.sh'), step.script); writeFileSync(join(dir, 'log'), '')
    // The date is taken before and after, and either is accepted, so a run across midnight UTC holds.
    // For the same reason an existing marker is seeded for the next day too.
    const before = utcToday()
    if (markerToday) for (const d of [before, new Date(Date.now() + 864e5).toISOString().slice(0, 10)]) writeFileSync(join(dir, 'complete', d), '1\n')
    const env = { PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, STUB_DIR: dir, R2_BUCKET: 'bkt', ...stub }
    if (runId !== null) env.GITHUB_RUN_ID = runId
    const r = spawnSync('bash', ['-e', join(dir, 'step.sh')], { env, encoding: 'utf8', timeout: 30000 })
    const days = [before, utcToday()]
    const day = days.find((d) => existsSync(join(dir, 'complete', d)))
    return {
      code: r.status, stdout: r.stdout, out: r.stdout + r.stderr, days,
      marker: day ? readFileSync(join(dir, 'complete', day), 'utf8').trim() : null,
      log: readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean),
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const calls = (r, cmd) => r.log.filter((l) => l.split(' ')[0] === cmd)
const failed = (r) => Number.isInteger(r.code) && r.code !== 0
const marked = (r) => r.out.includes('Marked complete')
const namesMarker = (r) => r.days.some((d) => r.out.includes(`complete/${d}`))

let r = run()
ok('1: a clean run exits 0', r.code === 0)
ok('1: ... and reports the marker', r.days.some((d) => r.stdout.includes(`Marked complete: complete/${d}`)))
ok('1: ... which holds the run id', r.marker === '4242')
ok('1: ... and was read back after it was written',
  calls(r, 'rcat').length === 1 && calls(r, 'cat').length === 1 && r.log.indexOf(calls(r, 'cat')[0]) > r.log.indexOf(calls(r, 'rcat')[0]))

for (const [name, mode] of [['2: a marker that reads back empty', 'empty'], ['3: a marker with other content', 'other'], ['5: a failing read-back', 'fail']]) {
  r = run({ stub: { STUB_CAT: mode } })
  ok(`${name} fails the run`, failed(r) && !marked(r))
  ok(`${name} is reported by name`, r.out.includes('::error::') && namesMarker(r))
}

r = run({ stub: { STUB_RCAT: 'fail' } })
ok('4: a marker stored by an rcat that then fails is still a red run', failed(r) && !marked(r) && r.marker === '4242')

for (const [name, runId] of [['empty', ''], ['unset', null]]) {
  r = run({ runId })
  ok(`6: ${name} GITHUB_RUN_ID fails the run with an error`, failed(r) && r.out.includes('::error::') && !marked(r))
  ok(`6: ... and writes no marker (${name})`, calls(r, 'rcat').length === 0 && r.marker === null)
}

r = run({ stub: { STUB_COPY: 'b1' } })
ok('7: a failed first bucket fails the run, and the next bucket is still copied',
  failed(r) && calls(r, 'copy').some((l) => l.includes('supabase:b2')))
ok('7: ... and writes no marker', calls(r, 'rcat').length === 0 && r.marker === null)

// With no_head set, these per-bucket checks are what verifies a copy, so each must refuse a bad one.
for (const [name, stub, says] of [
  ['a failing check', { STUB_CHECK: 'fail' }, 'b1: check failed'],
  ['a check that compared by size only', { STUB_CHECK: 'size-only' }, 'b1: check compared some objects by size only'],
  ['a check with no summary line', { STUB_CHECK: 'no-summary' }, "b1: check output has no 'differences found' summary"],
  ['a source object without an MD5', { STUB_MD5: 'no-source' }, 'b1: 1 object(s) without an MD5; not copied'],
  ['a backup object without an MD5', { STUB_MD5: 'no-backup' }, '0 source and 1 backup object(s) without an MD5'],
  ['a backup object with a different MD5', { STUB_MD5: 'differs' }, '1 with different MD5s'],
]) {
  r = run({ stub })
  ok(`11: ${name} fails the run and says why`, failed(r) && r.out.includes('::error::') && r.out.includes(says))
  ok(`11: ... and writes no marker (${name})`, calls(r, 'rcat').length === 0 && r.marker === null)
}

r = run({ markerToday: true })
ok('8: an existing marker for today exits 0 with the warning', r.code === 0 && r.out.includes('::warning::'))
ok('8: ... and copies and writes nothing', calls(r, 'copy').length === 0 && calls(r, 'rcat').length === 0 && r.marker === '1')

done()
