// Self-test for scripts/review/adapters/*.mjs. Never spawns a real reviewer or makes a network call:
// every reviewer run injects spawnImpl / fetchImpl. Only the spawnCollect pipe tests spawn real `node` children.
// Run: node scripts/review/adapters/adapters.test.mjs
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { PassThrough } from 'node:stream'

// Keep every Gemini call off the real keychain: the seam names a missing path, so the env branch is taken.
process.env.GEMINI_BILLING_SECURITY_BIN = '/nonexistent/gemini-billing-test/security'

const codex = await import('./codex.mjs')
const claude = await import('./claude.mjs')
const gemini = await import('./gemini.mjs')
const { classifyOutcome } = await import('../runner.mjs')

const mkOk = (counter, log = console.log) => (n, c) => {
  if (c && typeof c.then === 'function') { counter.fail++; log('  FAIL', n, '(unawaited Promise)'); c.catch(() => {}); return }
  if (c) { counter.pass++ } else { counter.fail++; log('  FAIL', n) }
}
const counter = { pass: 0, fail: 0 }
const ok = mkOk(counter)
{
  const sub = { pass: 0, fail: 0 }
  const subOk = mkOk(sub, () => {})
  subOk('x', Promise.resolve(false))
  ok('ok() counts a Promise as a failure', sub.fail === 1 && sub.pass === 0)
}

const fakeChild = ({ respond, hang = false }) => {
  const child = new EventEmitter()
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough()
  const chunks = []
  child.killCalls = 0
  const close = (code, signal) => setImmediate(() => setImmediate(() => child.emit('close', code, signal)))
  child.kill = () => { child.killCalls++; child.stdout.end(); child.stderr.end(); close(null, 'SIGTERM'); return true }
  child.stdin.on('data', (d) => chunks.push(Buffer.from(d)))
  child.stdin.on('finish', () => {
    const r = respond(Buffer.concat(chunks).toString('utf8'))
    if (hang) return
    child.stdout.end(r.stdout ?? ''); child.stderr.end(r.stderr ?? '')
    close(r.code ?? 0, null)
  })
  return child
}

const innerJson = JSON.stringify({ verdict: 'pass', findings: [], inherited: [] })
const envelopeOk = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: innerJson })
const envelopeError = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' })

// --- vendors ---
ok('adapters name their vendors', codex.vendor === 'openai' && claude.vendor === 'anthropic' && gemini.vendor === 'google')
ok('gemini DEFAULT_MODEL matches the Python', gemini.DEFAULT_MODEL === 'gemini-3.1-pro-preview' && readFileSync(new URL('../gemini_review.py', import.meta.url), 'utf8').includes(`DEFAULT_MODEL = "${gemini.DEFAULT_MODEL}"`))

// --- claude ---
const claudeCalls = []
const claudeRun = (stdout, extra = {}) => claude.run({ prompt: 'PROMPT', timeoutMs: 10_000, ...extra, spawnImpl: (cmd, argv, opts) => { claudeCalls.push({ cmd, argv, opts }); return fakeChild({ respond: (input) => { claudeCalls.at(-1).input = input; return { stdout } } }) } })
ok('claude adapter unwraps .result and maps is_error to exit 1', (await claudeRun(envelopeError)).exitCode === 1 && (await claudeRun(envelopeOk)).stdout === innerJson)
ok('claude: a successful envelope exits 0', (await claudeRun(envelopeOk)).exitCode === 0)
ok('claude: an unparseable envelope is a failure, not a pass', (await claudeRun('not json')).exitCode === 1)
ok('claude: an envelope whose result is not a string is a failure', (await claudeRun(JSON.stringify({ is_error: false, result: 3 }))).exitCode === 1)
ok('claude: a verbose array envelope uses its result entry', (await claudeRun(JSON.stringify([{ type: 'system' }, JSON.parse(envelopeOk)]))).stdout === innerJson)
{
  const last = claudeCalls.at(-1)
  ok('claude: -p --model opus --output-format json, prompt on stdin, shell:false', last.cmd === 'claude' && last.argv.join(' ') === '-p --model opus --output-format json' && last.input === 'PROMPT' && last.opts.shell === false)
  await claudeRun(envelopeOk, { model: 'fable' })
  ok('claude: --model is overridable to fable', claudeCalls.at(-1).argv.join(' ') === '-p --model fable --output-format json')
}

// --- codex ---
const promptMarker = 'PROMPT-MARKER-7f3a'
let spawnArgs
const codexRes = await codex.run({
  prompt: `review this ${promptMarker}`, timeoutMs: 10_000,
  spawnImpl: (cmd, argv, opts) => {
    spawnArgs = { cmd, argv, opts }
    return fakeChild({ respond: (input) => { spawnArgs.input = input; writeFileSync(argv[argv.indexOf('-o') + 1], innerJson); return { stdout: 'progress chatter' } } })
  },
})
ok('codex: spawned with shell:false and the prompt on stdin, not argv', typeof spawnArgs.argv.join(' ') === 'string' && spawnArgs.argv.length > 0 && spawnArgs.input.includes(promptMarker) && spawnArgs.opts.shell === false && !spawnArgs.argv.join(' ').includes(promptMarker))
const oFile = spawnArgs.argv[spawnArgs.argv.indexOf('-o') + 1]
const schemaArg = spawnArgs.argv[spawnArgs.argv.indexOf('--output-schema') + 1]
ok('codex: exec --sandbox read-only --output-schema <abs schema> -o <tmp> -', spawnArgs.cmd === 'codex' && spawnArgs.argv[0] === 'exec' && spawnArgs.argv.join(' ').includes('--sandbox read-only') && spawnArgs.argv.at(-1) === '-' && isAbsolute(schemaArg) && existsSync(schemaArg) && schemaArg.endsWith('verdict.schema.json'))
ok('codex: the -o file is read as stdout and then deleted', codexRes.stdout === innerJson && codexRes.exitCode === 0 && existsSync(oFile) === false)
const noOut = await codex.run({ prompt: 'p', timeoutMs: 10_000, spawnImpl: () => fakeChild({ respond: () => ({ stdout: 'x', code: 0 }) }) })
ok('codex: no -o file -> empty stdout (refused downstream)', noOut.stdout === '' && classifyOutcome(noOut).outcome === 'refused')
const schema = JSON.parse(readFileSync(schemaArg, 'utf8'))
ok('verdict.schema.json requires verdict, findings and inherited', ['verdict', 'findings', 'inherited'].every((k) => schema.required.includes(k)) && schema.properties.verdict.enum.join() === 'pass,fail' && schema.properties.inherited.items.properties.status.enum.join() === 'resolved,open')

// --- child env: GEMINI_API_KEY never reaches codex or claude; claude runs with the lane-threshold hook off ---
{
  const given = { GEMINI_API_KEY: 'KEY-XYZ', PATH: '/some/bin', OTHER: '1' }
  const envOf = async (adapter, env) => {
    let seenEnv
    await adapter.run({ prompt: 'p', timeoutMs: 10_000, env, spawnImpl: (cmd, argv, opts) => { seenEnv = opts.env; return fakeChild({ respond: () => { const i = argv.indexOf('-o'); if (i >= 0) writeFileSync(argv[i + 1], innerJson); return { stdout: envelopeOk } } }) } })
    return seenEnv
  }
  const ce = await envOf(claude, given)
  ok('claude child env: no GEMINI_API_KEY, the rest kept', ce !== undefined && !('GEMINI_API_KEY' in ce) && ce.PATH === '/some/bin' && ce.OTHER === '1')
  ok('claude child env: LANE_THRESHOLD_DISABLE=1 (the variable .claude/hooks/lane-threshold.mjs reads)', ce !== undefined && ce.LANE_THRESHOLD_DISABLE === '1')
  const xe = await envOf(codex, given)
  ok('codex child env: no GEMINI_API_KEY, the rest kept', xe !== undefined && !('GEMINI_API_KEY' in xe) && xe.PATH === '/some/bin')
  ok('the caller\'s env object is not mutated', given.GEMINI_API_KEY === 'KEY-XYZ' && !('LANE_THRESHOLD_DISABLE' in given))
  const prev = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'PROC-KEY'
  let ce2, xe2
  try { ce2 = await envOf(claude, undefined); xe2 = await envOf(codex, undefined) } finally { if (prev === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prev }
  // Windows: process.env ignores case, a copy does not, so PATH may be spelled `Path` there. Compare by the real key.
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH')
  ok('with no env given, the children get process.env minus GEMINI_API_KEY', ce2 !== undefined && xe2 !== undefined && !('GEMINI_API_KEY' in ce2) && !('GEMINI_API_KEY' in xe2) && pathKey !== undefined && ce2[pathKey] === process.env[pathKey])
  // Windows env names ignore case, so a child would read `gemini_api_key` as GEMINI_API_KEY: strip every spelling.
  const mixed = await envOf(codex, { PATH: '/b', gemini_api_key: 'k1', Gemini_Api_Key: 'k2' })
  ok('a GEMINI_API_KEY in any letter case is removed', mixed !== undefined && !Object.keys(mixed).some((k) => k.toUpperCase() === 'GEMINI_API_KEY') && mixed.PATH === '/b')
  const hookSrc = readFileSync(new URL('../../../.claude/hooks/lane-threshold.mjs', import.meta.url), 'utf8')
  ok('the hook really honours LANE_THRESHOLD_DISABLE === \'1\'', hookSrc.includes("env.LANE_THRESHOLD_DISABLE === '1'"))
}

// --- timeout kills the child ---
{
  let child
  const r = await codex.run({ prompt: 'p', timeoutMs: 30, spawnImpl: () => { child = fakeChild({ respond: () => ({}), hang: true }); return child } })
  ok('a timeout kills the child and reports timedOut', r.timedOut === true && child.killCalls >= 1 && classifyOutcome(r).outcome === 'timeout')
}
// --- a missing binary names the install ---
{
  const r = await claude.run({ prompt: 'p', timeoutMs: 1000, spawnImpl: () => { const ch = new EventEmitter(); ch.stdout = new PassThrough(); ch.stderr = new PassThrough(); ch.stdin = new PassThrough(); setImmediate(() => ch.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))); return ch } })
  ok('a spawn error is a failure naming the install', r.exitCode !== 0 && /npm i -g @anthropic-ai\/claude-code/.test(r.stderr) && classifyOutcome(r).outcome === 'failed')
}

// --- Windows shim resolution (pure; injected where/readFile) ---
{
  const shim = 'C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd'
  const text = '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n'
  const r = codex.resolveCommand('codex', { install: 'npm i -g @openai/codex', platform: 'win32', execPath: 'C:\\node\\node.exe', whereImpl: () => `${shim}\r\n`, readFileImpl: () => text })
  ok('windows: a .cmd shim resolves to node + its target script', r.cmd === 'C:\\node\\node.exe' && r.args.length === 1 && r.args[0] === 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js')
  const old = codex.resolveCommand('codex', { install: 'x', platform: 'win32', execPath: 'n.exe', whereImpl: () => shim, readFileImpl: () => '"%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*' })
  ok('windows: an older %~dp0 shim resolves too', old.args[0].endsWith('\\node_modules\\@openai\\codex\\bin\\codex.js'))
  const exe = codex.resolveCommand('codex', { install: 'x', platform: 'win32', whereImpl: () => 'C:\\bin\\codex.exe\r\n' })
  ok('windows: a native .exe is spawned directly', exe.cmd === 'C:\\bin\\codex.exe' && exe.args.length === 0)
  let msg = ''
  try { codex.resolveCommand('codex', { install: 'npm i -g @openai/codex', platform: 'win32', whereImpl: () => shim, readFileImpl: () => 'garbage' }) } catch (e) { msg = e.message }
  ok('windows: an unresolvable shim fails naming the install', /npm i -g @openai\/codex/.test(msg))
  msg = ''
  try { codex.resolveCommand('codex', { install: 'npm i -g @openai/codex', platform: 'win32', whereImpl: () => '' }) } catch (e) { msg = e.message }
  ok('windows: nothing on PATH fails naming the install', /npm i -g @openai\/codex/.test(msg))
  ok('non-windows: the bare name', codex.resolveCommand('codex', { platform: 'darwin' }).cmd === 'codex')
}

// --- gemini ---
if (process.env.GEMINI_BILLING_SECURITY_BIN !== '/nonexistent/gemini-billing-test/security') { console.error('seam not set'); process.exit(1) }
ok('gemini tests: the seam points at a missing path', !existsSync(process.env.GEMINI_BILLING_SECURITY_BIN))
const sse = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
const ev = (text, finishReason) => ({ candidates: [{ content: { parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }] })
const fetchCalls = []
const fetchWith = (body, status = 200) => async (url, init) => { fetchCalls.push({ url, init }); return typeof body === 'function' ? body() : new Response(body, { status }) }
const KEY = 'KEY123'
const gRun = (fetchImpl, extra = {}) => gemini.run({ prompt: 'PROMPT', timeoutMs: 10_000, env: { GEMINI_API_KEY: KEY }, fetchImpl, ...extra })
const geminiOutcome = async (body, status) => classifyOutcome(await gRun(fetchWith(body, status))).outcome

const streamStop = sse(ev(innerJson.slice(0, 10)), ev(innerJson.slice(10), 'STOP'))
const streamNoFinish = sse(ev(innerJson))
const streamSafety = sse(ev(innerJson, 'SAFETY'))
const streamMaxTokens = sse(ev(innerJson, 'MAX_TOKENS'))

ok('gemini: a STOP stream completes with the joined text', (await geminiOutcome(streamStop)) === 'completed' && (await gRun(fetchWith(streamStop))).stdout === innerJson)
ok('gemini: valid verdict JSON in a stream with no finish reason -> failed', (await geminiOutcome(streamNoFinish)) === 'failed')
ok('gemini: finishReason SAFETY -> failed', (await geminiOutcome(streamSafety)) === 'failed')
ok('gemini: MAX_TOKENS -> truncated', (await geminiOutcome(streamMaxTokens)) === 'truncated')
ok('gemini: a non-2xx response -> failed', (await geminiOutcome(streamStop, 500)) === 'failed')
ok('gemini: a dropped stream -> failed', (await geminiOutcome(() => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse(ev(innerJson)))); c.error(new Error('socket hang up')) } })))) === 'failed')

fetchCalls.length = 0
await gRun(fetchWith(streamStop))
{
  const call = fetchCalls[0]
  const body = JSON.parse(call.init.body)
  ok('gemini: the Python endpoint, key in the x-goog-api-key header and never in the URL', call.url === `https://generativelanguage.googleapis.com/v1beta/models/${gemini.DEFAULT_MODEL}:streamGenerateContent?alt=sse` && call.init.headers['x-goog-api-key'] === KEY && !call.url.includes(KEY))
  ok('gemini: the Python request body', call.init.method === 'POST' && body.contents[0].parts[0].text === 'PROMPT' && body.generationConfig.temperature === 0)
}

fetchCalls.length = 0
const over = await gRun(fetchWith(streamStop), { diffBytes: 400_001 })
ok('gemini: a 400,001-byte diff makes no request', fetchCalls.length === 0)
ok('gemini: an over-cap diff is a failure naming the cap', over.exitCode !== 0 && /400000/.test(over.stderr) && classifyOutcome(over).outcome === 'failed')
await gRun(fetchWith(streamStop), { diffBytes: 400_000 })
ok('gemini: a diff of exactly 400,000 bytes is sent', fetchCalls.length === 1)
fetchCalls.length = 0
await gRun(fetchWith(streamStop), { prompt: 'é'.repeat(200_001) })
ok('gemini: without diffBytes the prompt is measured in UTF-8 bytes', fetchCalls.length === 0)

const noKey = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: {}, fetchImpl: fetchWith(streamStop) })
ok('gemini: a missing key fails before any request', noKey.exitCode !== 0 && /GEMINI_API_KEY/.test(noKey.stderr))

// --- gemini loadKey (spec §4.2): keychain on a Mac, GEMINI_API_KEY elsewhere; no fallback between them ---
{
  const SEAM = '/nonexistent/gemini-billing-test/security'
  const ENVKEY = 'ENV-KEY-XYZ'
  // The `password:` line `security ... -g` prints for a stored value (spec §3 item 2, measured on macOS 27.0.1).
  const renderG = (value) => {
    const b = Buffer.from(value)
    if (b.length === 0) return Buffer.from('password: \n')
    return b.every((c) => c >= 0x20 && c <= 0x7e && c !== 0x5c) ? quoted(b) : Buffer.from(`password: 0x${b.toString('hex').toUpperCase()}\n`)
  }
  // The quoted form whatever the bytes, including ones the CLI would encode.
  const quoted = (value) => Buffer.concat([Buffer.from('password: "'), Buffer.from(value), Buffer.from('"\n')])
  const ATTRS = Buffer.from('keychain: "SECRET-ATTR"\n    "svce"<blob>="gemini-magora"\n')
  const fakeSpawn = ({ value = 'k-abc', stderr = Buffer.concat([Buffer.from('SECRET-STDERR\n'), renderG(value)]), stdout = ATTRS, status = 0, error, signal = null } = {}) => {
    const calls = []
    const fn = (cmd, argv, opts) => { calls[calls.length] = { cmd, argv, opts }; return { status, stdout, stderr, error, signal } }
    fn.calls = calls
    return fn
  }
  const lstatFinds = (path) => { const seen = []; const fn = (p) => { seen[seen.length] = p; if (p === path) return {}; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }; fn.seen = seen; return fn }
  const lstatNone = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }
  const withSeam = (v, f) => { const old = process.env.GEMINI_BILLING_SECURITY_BIN; if (v === undefined) delete process.env.GEMINI_BILLING_SECURITY_BIN; else process.env.GEMINI_BILLING_SECURITY_BIN = v; try { return f() } finally { process.env.GEMINI_BILLING_SECURITY_BIN = old } }
  const kc = (spawnOpts, env = { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }) => { const sp = fakeSpawn(spawnOpts); return { sp, r: gemini.loadKey({ env, spawnSyncImpl: sp, lstatImpl: lstatFinds(SEAM) }) } }

  const good = kc()
  ok('gemini loadKey: constants', gemini.KEYCHAIN_SERVICE === 'gemini-magora' && gemini.SECURITY_SEAM_VAR === 'GEMINI_BILLING_SECURITY_BIN' && gemini.SECURITY_BIN === '/usr/bin/security' && gemini.SECURITY_TIMEOUT_MS === 10_000)
  ok('gemini loadKey: the keychain value is returned', good.r.key === 'k-abc')
  const c0 = good.sp.calls[0]
  ok('gemini loadKey: runs the seam with the service-only lookup', good.sp.calls.length === 1 && c0.cmd === SEAM && JSON.stringify(c0.argv) === JSON.stringify(['find-generic-password', '-g', '-s', 'gemini-magora']))
  ok('gemini loadKey: stdin closed, 10 s timeout', c0.opts.stdio[0] === 'ignore' && c0.opts.timeout === 10_000)
  ok('gemini loadKey: the keychain wins over GEMINI_API_KEY', good.r.key !== ENVKEY)

  // Everything that must stay withheld, including the hex `-g` prints for an encoded value (SENT..., tab and newline).
  const leaks = (s) => ['k-abc', 'SECRET-STDERR', 'SECRET-ATTR', ENVKEY, 'SENT'].some((v) => s.includes(v)) || /53454e54|090a/i.test(s)
  const refusals = {
    'status 44': [{ status: 44 }, /security exited 44/],
    'ETIMEDOUT': [{ error: { code: 'ETIMEDOUT' }, status: null }, /timed out/],
    'EACCES': [{ error: { code: 'EACCES' }, status: null }, /could not be run \(EACCES\)/],
    'SIGKILL': [{ signal: 'SIGKILL', status: null }, /killed \(SIGKILL\)/],
    'non-UTF-8': [{ stderr: Buffer.from([0xff, 0xfe]) }, /not UTF-8/],
    'empty': [{ value: '' }, /item is empty/],
    'whitespace-only': [{ value: ' ' }, /internal whitespace.*length=1\)/],
    'internal space': [{ stderr: quoted('SENT1 SENT2') }, /internal whitespace.*length=11/],
    'internal U+0085': [{ stderr: quoted('SENT1\u0085SENT2') }, /internal whitespace.*length=11/],
    'internal U+001F': [{ stderr: quoted('SENT1\u001fSENT2') }, /internal whitespace.*length=11/],
    'latin-1 failure': [{ stderr: quoted('SENT\u20ac\u00e9') }, /cannot be sent in an HTTP header.*length=6/],
    'leading U+FEFF (above latin-1)': [{ stderr: quoted('\ufeffSENTkey') }, /cannot be sent in an HTTP header.*length=8/],
    'an error beats a valid status and value': [{ error: { code: 'EACCES' }, status: 0, value: 'SENTkey' }, /could not be run \(EACCES\)/],
    'ETIMEDOUT beats a valid status and value': [{ error: { code: 'ETIMEDOUT' }, status: 0, value: 'SENTkey' }, /timed out/],
    'a signal beats a valid status and value': [{ signal: 'SIGKILL', status: 0, value: 'SENTkey' }, /killed \(SIGKILL\)/],
    'hex form, tab and newline': [{ value: '\t\n' }, /not printable ASCII/],
    'hex form, U+007F': [{ value: 'SENT\u007f' }, /not printable ASCII/],
    'hex form, backslash': [{ value: 'SENT\\x' }, /not printable ASCII/],
    'hex form, U+4E2D': [{ value: 'SENT\u4e2d' }, /not printable ASCII/],
    'hex form with its escaped rendering': [{ stderr: Buffer.from('password: 0x090A  "\\011\\012"\n') }, /not printable ASCII/],
    'leading space, not stripped': [{ value: ' abc' }, /internal whitespace.*length=4/],
    'trailing space, not stripped': [{ value: 'abc ' }, /internal whitespace.*length=4/],
    'U+0001': [{ stderr: quoted('SENT\u0001SENT') }, /control character.*length=9/],
    'U+007F, quoted': [{ stderr: quoted('SENT\u007fSENT') }, /control character.*length=9/],
    'U+0001 after an astral character (length in code points)': [{ stderr: quoted('\u{1F600}\u0001') }, /control character.*length=2\)/],
    'a space after an astral character (length in code points)': [{ stderr: quoted('\u{1F600} ') }, /internal whitespace.*length=2\)/],
    'NUL': [{ stderr: quoted('SENT\u0000SENT') }, /control character.*length=9/],
  }
  // The same twelve values as UNEXPECTED in test_gemini_review.py.
  const unexpected = [
    '', 'SENT\n', 'password: "SENT\n', 'password: "\n', 'password: ""\n',
    'password:\n', 'password: SENT\n', 'password: "SENT"\r\n', ' password: "SENT"\n',
    '\ufeffpassword: "SENT"\n', 'password: "SENT"\npassword: "SENT"\n',
    'password: "SENT"\npassword: 0x090A\n',
  ]
  ok('gemini loadKey: twelve unexpected outputs are covered', unexpected.length === 12)
  for (const t of unexpected) refusals[`unexpected output ${JSON.stringify(t)}`] = [{ stderr: Buffer.from(t) }, /unexpected output/]
  for (const [name, [o, cause]] of Object.entries(refusals)) {
    const { r } = kc(o)
    const bad = leaks(r.error ?? '')
    ok(`gemini loadKey: keychain ${name} refuses with its own cause, no env fallback, nothing withheld leaks`, r.key === undefined && typeof r.error === 'string' && /gemini-magora/.test(r.error) && cause.test(r.error) && !bad)
  }
  ok('gemini loadKey: a refusal ends "Nothing was sent. Value withheld."', kc({ status: 44 }).r.error.endsWith('Nothing was sent. Value withheld.'))

  for (const v of ['090a', '0x41', 'a"b"c', '"']) ok(`gemini loadKey: a printable value is returned verbatim (${v})`, kc({ value: v }).r.key === v)

  const envOnly = (env) => gemini.loadKey({ env, spawnSyncImpl: fakeSpawn(), lstatImpl: lstatNone })
  ok('gemini loadKey: the env branch returns GEMINI_API_KEY trimmed', envOnly({ GEMINI_API_KEY: ' abc\n' }).key === 'abc')
  ok('gemini loadKey: the env branch never spawns', (() => { const sp = fakeSpawn(); gemini.loadKey({ env: { GEMINI_API_KEY: 'x' }, spawnSyncImpl: sp, lstatImpl: lstatNone }); return sp.calls.length === 0 })())
  const unset = envOnly({})
  ok('gemini loadKey: the env branch with no key refuses, naming GEMINI_API_KEY', unset.key === undefined && /GEMINI_API_KEY/.test(unset.error))
  const nl = envOnly({ GEMINI_API_KEY: 'a\nb' })
  ok('gemini loadKey: the env branch refuses internal whitespace without echoing it', nl.key === undefined && /length=3/.test(nl.error) && !nl.error.includes('a\nb'))

  for (const [name, v, cause] of [['non-latin-1', 'SENT\u20ac', /HTTP header.*length=5/], ['U+0085', 'SENT1\u0085SENT2', /internal whitespace.*length=11/], ['U+001F', 'SENT1\u001fSENT2', /internal whitespace.*length=11/], ['leading U+FEFF', '\ufeffSENT', /HTTP header.*length=5/], ['U+0001', 'SENT\u0001SENT', /control character.*length=9/], ['U+007F', 'SENT\u007fSENT', /control character.*length=9/], ['NUL', 'SENT\u0000SENT', /control character.*length=9/]]) {
    const r = envOnly({ GEMINI_API_KEY: v })
    ok(`gemini loadKey: the env branch refuses ${name} without echoing it`, r.key === undefined && cause.test(r.error) && !r.error.includes('SENT'))
  }
  ok('gemini loadKey: the env branch strips Python whitespace at the edges (U+0085, U+001F) but not U+FEFF', envOnly({ GEMINI_API_KEY: '\u0085\u001fabc\u001f' }).key === 'abc' && envOnly({ GEMINI_API_KEY: '\ufeffabc' }).key === undefined)
  ok('gemini loadKey: a BOM on the output is not stripped by the decoder', /unexpected output/.test(kc({ stderr: Buffer.from('\ufeffpassword: "abc"\n') }).r.error))

  // Only a definite absence (ENOENT, ENOTDIR) picks the env branch; any other lstat failure refuses.
  const lstatThrows = (code) => () => { throw Object.assign(new Error(code || 'boom'), code ? { code } : {}) }
  const viaLstat = (code) => { const sp = fakeSpawn(); return { sp, r: gemini.loadKey({ env: { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }, spawnSyncImpl: sp, lstatImpl: lstatThrows(code) }) } }
  const eacces = viaLstat('EACCES')
  ok('gemini loadKey: an lstat EACCES refuses, names the code, never spawns, no env fallback', eacces.r.key === undefined && /could not check .*\(EACCES\)/.test(eacces.r.error) && !eacces.r.error.includes(ENVKEY) && eacces.sp.calls.length === 0)
  const nocode = viaLstat(undefined)
  ok('gemini loadKey: an lstat error with no code refuses, never spawns', nocode.r.key === undefined && /could not check .*\(error\)/.test(nocode.r.error) && nocode.sp.calls.length === 0)
  ok('gemini loadKey: an lstat ENOTDIR is absence: the env branch', viaLstat('ENOTDIR').r.key === ENVKEY)

  // nothing reaches stdout, stderr or the console, for the success and for every refusal (spec §5)
  const capture = async (fn) => {
    const written = []
    const ow = process.stdout.write, ew = process.stderr.write
    const cl = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug }
    process.stdout.write = (c) => { written[written.length] = String(c); return true }
    process.stderr.write = (c) => { written[written.length] = String(c); return true }
    for (const k of Object.keys(cl)) console[k] = (...a) => { written[written.length] = a.join(' ') }
    try { await fn() } finally { process.stdout.write = ow; process.stderr.write = ew; Object.assign(console, cl) }
    return written.join('')
  }
  for (const [name, o] of [['success', {}], ...Object.entries(refusals).map(([n, [x]]) => [n, x])]) {
    let ran
    const w1 = await capture(() => { kc(o) })
    ok(`gemini loadKey: writes nothing to stdout, stderr or the console (${name})`, w1 === '')
    const w2 = await capture(async () => { ran = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }, fetchImpl: fetchWith(streamStop), spawnSyncImpl: fakeSpawn(o), lstatImpl: lstatFinds(SEAM) }) })
    ok(`gemini run: writes nothing and returns neither the value nor SECRET-STDERR (${name})`, w2 === '' && !leaks(`${ran.stdout}${ran.stderr}`))
  }

  // seam precedence: env, then process.env, then /usr/bin/security
  const probe = (env) => { const l = lstatFinds('/never'); gemini.loadKey({ env, spawnSyncImpl: fakeSpawn(), lstatImpl: l }); return l.seen[0] }
  withSeam('/from/process', () => {
    ok('gemini loadKey: an env seam beats the process.env seam', probe({ GEMINI_BILLING_SECURITY_BIN: '/from/env' }) === '/from/env')
    ok('gemini loadKey: the process.env seam applies when env lacks it', probe({}) === '/from/process')
    ok('gemini loadKey: an empty env seam falls through to process.env', probe({ GEMINI_BILLING_SECURITY_BIN: '' }) === '/from/process')
  })
  withSeam('', () => ok('gemini loadKey: both seams empty -> /usr/bin/security', probe({ GEMINI_BILLING_SECURITY_BIN: '' }) === '/usr/bin/security'))
  ok('gemini loadKey: the module-level seam is restored', process.env.GEMINI_BILLING_SECURITY_BIN === SEAM)

  // run(): a keychain refusal returns exit 2 before any request
  const before = fetchCalls.length
  const refused = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }, fetchImpl: fetchWith(streamStop), spawnSyncImpl: fakeSpawn({ status: 44 }), lstatImpl: lstatFinds(SEAM) })
  ok('gemini run: a keychain refusal is exit 2, names gemini-magora, sends nothing', refused.exitCode === 2 && /gemini-magora/.test(refused.stderr) && fetchCalls.length === before && !refused.stderr.includes(ENVKEY))
  // The key check comes before the size check: an over-cap input still refuses on the key, not the size.
  const refusedOverCap = await gemini.run({ prompt: 'p', diffBytes: 400_001, timeoutMs: 1000, env: { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }, fetchImpl: fetchWith(streamStop), spawnSyncImpl: fakeSpawn({ status: 44 }), lstatImpl: lstatFinds(SEAM) })
  ok('gemini run: the key refusal precedes the size check', refusedOverCap.exitCode === 2 && /security exited 44/.test(refusedOverCap.stderr) && !/400000/.test(refusedOverCap.stderr) && fetchCalls.length === before)
  for (const [name, c] of [['U+0001', '\u0001'], ['U+007F', '\u007f']]) {
    const x = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: { GEMINI_API_KEY: `SENT${c}SENT` }, fetchImpl: fetchWith(streamStop), lstatImpl: lstatNone })
    ok(`gemini run: a control character in GEMINI_API_KEY is exit 2 and sends nothing (${name})`, x.exitCode === 2 && /control character/.test(x.stderr) && !x.stderr.includes('SENT') && fetchCalls.length === before)
  }
  const nul = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: { GEMINI_BILLING_SECURITY_BIN: SEAM, GEMINI_API_KEY: ENVKEY }, fetchImpl: fetchWith(streamStop), spawnSyncImpl: fakeSpawn({ stderr: quoted('SENT\u0000SENT') }), lstatImpl: lstatFinds(SEAM) })
  ok('gemini run: a NUL in the keychain value is exit 2 and sends nothing', nul.exitCode === 2 && /control character/.test(nul.stderr) && !nul.stderr.includes('SENT') && fetchCalls.length === before)
  const viaKc = await gemini.run({ prompt: 'p', timeoutMs: 1000, env: { GEMINI_BILLING_SECURITY_BIN: SEAM }, fetchImpl: fetchWith(streamStop), spawnSyncImpl: fakeSpawn({ value: 'KC-KEY' }), lstatImpl: lstatFinds(SEAM) })
  ok('gemini run: the keychain key is the one sent', viaKc.exitCode === 0 && fetchCalls[fetchCalls.length - 1].init.headers['x-goog-api-key'] === 'KC-KEY')
  ok('gemini parity: the Python source carries the same service and seam names', (() => { const py = readFileSync(new URL('../gemini_review.py', import.meta.url), 'utf8'); return py.includes('KEYCHAIN_SERVICE = "gemini-magora"') && py.includes('SECURITY_SEAM_VAR = "GEMINI_BILLING_SECURITY_BIN"') })())
}

// the key never appears, even when the transport or the server quotes it
{
  const outs = []
  outs.push(await gRun(async () => { throw new Error(`connect ECONNREFUSED https://x/?key=${KEY}`) }))
  outs.push(await gRun(fetchWith(`{"error":"bad key ${KEY}"}`, 400)))
  outs.push(await gRun(fetchWith(sse(ev(`echo ${KEY}`, 'SAFETY')))))
  outs.push(await gRun(fetchWith(() => new Response(new ReadableStream({ start(c) { c.error(new Error(`reset by ${KEY}`)) } })))))
  const all = outs.map((o) => `${o.stdout}\n${o.stderr}`).join('\n')
  ok('gemini: the error output under test is non-empty and quotes the causes', typeof all === 'string' && all.length > 0 && /ECONNREFUSED/.test(all) && /400/.test(all) && /reset by/.test(all))
  ok('gemini: the API key never appears in stdout or stderr', !all.includes('KEY123'))
}
// undici's generic "fetch failed" hides the reason in e.cause: report its code and message (redacted)
{
  const cause = Object.assign(new Error(`Headers Timeout Error for ${KEY}`), { code: 'UND_ERR_HEADERS_TIMEOUT' })
  const r = await gRun(async () => { throw new TypeError('fetch failed', { cause }) })
  ok('gemini: a transport failure reports the cause code and message', r.exitCode === 1 && /fetch failed/.test(r.stderr) && /UND_ERR_HEADERS_TIMEOUT/.test(r.stderr) && /Headers Timeout Error/.test(r.stderr))
  ok('gemini: the cause message is redacted too', typeof r.stderr === 'string' && r.stderr.length > 0 && r.stderr.includes(KEY) === false)
  const dropped = await gRun(fetchWith(() => new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })) } }))))
  ok('gemini: a dropped stream reports the cause code', /stream dropped/.test(dropped.stderr) && /UND_ERR_SOCKET/.test(dropped.stderr))
}
// a timeout aborts the request
{
  const r = await gemini.run({ prompt: 'p', timeoutMs: 30, env: { GEMINI_API_KEY: KEY }, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) })
  ok('gemini: a timeout aborts and reports timedOut', r.timedOut === true && classifyOutcome(r).outcome === 'timeout')
}
ok('gemini: parseSse folds text and the last finish reason', (() => { const p = gemini.parseSse(streamStop); return p.text === innerJson && p.finish === 'STOP' })())

// The default transport is node:http(s), not globalThis.fetch: undici's fetch gives up after 300 s with no
// response headers (UND_ERR_HEADERS_TIMEOUT), and Gemini sends none until it has read a large diff. Measured
// 2026-11-06 on PR B's 267 KB diff: two runs failed at exactly 300 s. Only the caller's timeoutMs bounds it.
{
  const { createServer } = await import('node:http')
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ method: req.method, key: req.headers['x-goog-api-key'], body })
      if (req.url.startsWith('/slow')) setTimeout(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(streamStop) }, 300)
      else if (req.url.startsWith('/err')) { res.writeHead(500); res.end('boom') }
      else if (req.url.startsWith('/cut')) { res.writeHead(200); res.write('data: {"candidates":['); setTimeout(() => res.socket.destroy(), 20) }
      else if (req.url.startsWith('/hang')) { /* never answers */ }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    ok('gemini: the default transport is nodeFetch, not globalThis.fetch', gemini.defaultFetch === gemini.nodeFetch && gemini.nodeFetch !== globalThis.fetch)
    const r = await gemini.nodeFetch(`${base}/slow`, { method: 'POST', headers: { 'x-goog-api-key': 'K', 'Content-Type': 'application/json' }, body: '{"a":1}' })
    const t = await r.text()
    ok('gemini nodeFetch: headers that arrive late still yield status, ok and the full body', r.status === 200 && r.ok === true && t === streamStop)
    ok('gemini nodeFetch: sends the method, the key header and the body', seen.length === 1 && seen[0].method === 'POST' && seen[0].key === 'K' && seen[0].body === '{"a":1}')
    const e = await gemini.nodeFetch(`${base}/err`, { method: 'POST', headers: {}, body: '' })
    ok('gemini nodeFetch: a 500 is ok:false with its body', e.ok === false && e.status === 500 && (await e.text()) === 'boom')
    const cut = await gemini.nodeFetch(`${base}/cut`, { method: 'POST', headers: {}, body: '' })
    ok('gemini nodeFetch: a body cut off mid-stream rejects text()', await cut.text().then(() => false, () => true))
    const ac = new AbortController()
    const hung = gemini.nodeFetch(`${base}/hang`, { method: 'POST', headers: {}, body: '', signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    ok('gemini nodeFetch: an abort rejects with an AbortError', await hung.then(() => false, (err) => err && err.name === 'AbortError'))
    const through = await gemini.run({ prompt: 'p', timeoutMs: 40, env: { GEMINI_API_KEY: KEY }, fetchImpl: (url, init) => gemini.nodeFetch(`${base}/hang`, init) })
    ok('gemini: run over nodeFetch times out through the caller timeout', through.timedOut === true && classifyOutcome(through).outcome === 'timeout')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

// --- a descendant holding the child's pipes cannot hold the result (Codex, mark-reviewed, PR #77) ---
// Real subprocesses: the child starts a grandchild that inherits stdout/stderr and lives GRAND_MS, so 'close'
// waits for the grandchild. The result must come once the child has exited (plus the drain), not at 'close'.
{
  const GRAND_MS = 6000
  const grand = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${GRAND_MS})'], { stdio: ['ignore', 'inherit', 'inherit'] })`
  const timed = async (args, timeoutMs) => { const t0 = Date.now(); const r = await codex.spawnCollect({ cmd: process.execPath, args, input: '', timeoutMs, install: 'x' }); return { r, ms: Date.now() - t0 } }
  const a = await timed(['-e', `${grand}; process.stdout.write('PARTIAL'); setInterval(() => {}, 1000)`], 300)
  ok(`a timed-out child whose grandchild holds the pipes resolves without waiting for the grandchild (${a.ms} ms)`, a.r.timedOut === true && a.ms < codex.DRAIN_MS && a.r.stdout.includes('PARTIAL') && classifyOutcome(a.r).outcome === 'timeout')
  const b = await timed(['-e', `${grand}; process.stdout.write('DONE'); process.exit(0)`], 60_000)
  ok(`a child that exits while its grandchild holds the pipes resolves after the drain (${b.ms} ms)`, b.r.timedOut === false && b.r.exitCode === 0 && b.ms < GRAND_MS - 2000 && b.r.stdout.includes('DONE'))
  // A successful exit before the deadline stays successful when the pipes close after it (Codex, mark-reviewed).
  const c = await timed(['-e', `${grand}; process.stdout.write('DONE'); process.exit(0)`], 500)
  ok(`a child that exits before its deadline is not timed out by the drain (${c.ms} ms)`, c.r.timedOut === false && c.r.exitCode === 0 && c.r.stdout.includes('DONE') && classifyOutcome(c.r).outcome !== 'timeout')
  // The caller's process must be free to exit too: the drained pipes are closed, not left referenced until the
  // grandchild lets go. The runner script below never calls process.exit.
  const codexUrl = new URL('./codex.mjs', import.meta.url).href
  const caller = `const { spawnCollect } = await import(${JSON.stringify(codexUrl)}); await spawnCollect({ cmd: process.execPath, args: ['-e', ${JSON.stringify(`${grand}; process.exit(0)`)}], input: '', timeoutMs: 60000, install: 'x' })`
  const t0 = Date.now()
  await new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', caller], { stdio: 'ignore' }); c.on('exit', res) })
  const callerMs = Date.now() - t0
  ok(`the calling process exits without waiting for the grandchild (${callerMs} ms)`, callerMs < GRAND_MS - 2000)
}

console.log(`${counter.pass} passed, ${counter.fail} failed`)
process.exit(counter.fail ? 1 : 0)
