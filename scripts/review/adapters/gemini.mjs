// Gemini reviewer adapter: a Node port of scripts/review/gemini_review.py's request (same streaming endpoint,
// same body, the key in the x-goog-api-key header). As in the Python, only a stream whose final finishReason is
// STOP can complete: MAX_TOKENS is truncated; no finish reason, a dropped stream, a non-2xx response or any
// other reason is a failure, whatever text arrived. One attempt: the Python's RULES_STEPS ladder retries a
// shrinking rules payload, and this prompt has none.
//
// On a Mac the key is the keychain item gemini-magora (this adapter always bills the Magora Project, with no
// fallback); where /usr/bin/security does not exist (CI) it is GEMINI_API_KEY. It is never placed in the URL;
// every message this adapter returns passes through redact(), so a transport or server error that quotes the
// key cannot carry it out.
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'

export const vendor = 'google'
export const DEFAULT_MODEL = 'gemini-3.1-pro-preview'
export const MAX_DIFF_BYTES = 400_000

// Key resolution; mirrors load_key() in gemini_review.py (a test pins the two literals together).
export const SECURITY_BIN = '/usr/bin/security'
export const SECURITY_TIMEOUT_MS = 10_000
export const KEYCHAIN_SERVICE = 'gemini-magora'
// Test seam, the same name the Python reads: it replaces SECURITY_BIN both as the binary run and as the path
// whose existence picks the keychain branch.
export const SECURITY_SEAM_VAR = 'GEMINI_BILLING_SECURITY_BIN'

// The characters Python's str.isspace() accepts (derived with Python 3.15.2:
// [hex(i) for i in range(0x110000) if chr(i).isspace()]). JS \s and trim() differ (they miss U+001C-U+001F and
// U+0085 and include U+FEFF), and load_key() uses str.strip() and isspace(), so both are derived from this one set.
export const PY_SPACE_CLASS = '[\\u0009-\\u000D\\u001C-\\u0020\\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000]'
const PY_SPACE = new RegExp(PY_SPACE_CLASS)
const PY_EDGE = new RegExp(`^${PY_SPACE_CLASS}+|${PY_SPACE_CLASS}+$`, 'gu')
export const pyStrip = (v) => String(v).replace(PY_EDGE, '')

const unavailable = (reason) => ({ error: `No Gemini key for the Magora Project (keychain service ${KEYCHAIN_SERVICE}): ${reason}. Nothing was sent. Value withheld.` })

// The key goes into a request header: refuse whitespace, control characters and anything outside latin-1.
// Carries the length only.
const checkKey = (value) => {
  const codes = [...value].map((ch) => ch.codePointAt(0)) // code points, as Python's len() counts
  if (PY_SPACE.test(value)) return unavailable(`the key contains internal whitespace, probably pasted with a line break (length=${codes.length})`)
  if (codes.some((c) => c < 0x20 || c === 0x7f)) return unavailable(`the key contains a control character (length=${codes.length})`)
  if (codes.some((c) => c > 0xff)) return unavailable(`the key contains characters that cannot be sent in an HTTP header (length=${codes.length})`)
  return { key: value }
}

// { value } or { error } from the stderr of `security ... -g`; mirrors _parse_g() in gemini_review.py. A value of
// printable ASCII with no backslash is printed as `password: "<value>"`, nothing inside escaped; any other value
// as `password: 0x<HEX>`, and an empty one as `password: `. Only the quoted form is accepted, verbatim.
export const parseG = (text) => {
  const lines = text.split('\n').filter((l) => l.startsWith('password:'))
  if (lines.length !== 1) return unavailable('security printed unexpected output')
  const [line] = lines
  const prefix = 'password: "'
  if (line.startsWith('password: 0x')) return unavailable('the keychain value is not printable ASCII')
  if (line === 'password: ') return unavailable('the keychain item is empty')
  const value = line.slice(prefix.length, -1)
  if (!value || line !== `${prefix}${value}"`) return unavailable('security printed unexpected output')
  return { value }
}

// { key } or { error }. Never puts the key, or anything `security` printed, in an error.
export const loadKey = ({ env = process.env, spawnSyncImpl = spawnSync, lstatImpl = lstatSync } = {}) => {
  const security = env[SECURITY_SEAM_VAR] || process.env[SECURITY_SEAM_VAR] || SECURITY_BIN
  // Only a proven absence picks the env branch; any other lstat failure leaves it unknown, so refuse.
  let onMac = true
  try { lstatImpl(security) } catch (e) {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return unavailable(`could not check ${security} (${e?.code || 'error'})`)
    onMac = false
  }
  if (onMac) {
    // -g, not -w: -w prints a value it cannot show as bare hex, with nothing to tell it from a key that is itself hex.
    const r = spawnSyncImpl(security, ['find-generic-password', '-g', '-s', KEYCHAIN_SERVICE], { stdio: ['ignore', 'pipe', 'pipe'], timeout: SECURITY_TIMEOUT_MS })
    if (r.error && r.error.code === 'ETIMEDOUT') return unavailable(`the keychain read timed out after ${SECURITY_TIMEOUT_MS / 1000}s`)
    if (r.error) return unavailable(`${security} exists but could not be run (${r.error.code || 'error'})`)
    if (r.signal) return unavailable(`the keychain read was killed (${r.signal})`)
    if (r.status !== 0) return unavailable(`the keychain item is missing or unreadable (security exited ${r.status})`)
    let text
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.stderr) } catch { return unavailable('security printed output that is not UTF-8 text') }
    const parsed = parseG(text)
    return parsed.error ? parsed : checkKey(parsed.value)
  }
  const value = pyStrip(env.GEMINI_API_KEY ?? '')
  if (!value) return unavailable('GEMINI_API_KEY is not set. In CI or a cloud session it comes from the environment\'s variables')
  return checkKey(value)
}

// The default transport. Not globalThis.fetch: undici's fetch fails with UND_ERR_HEADERS_TIMEOUT when no
// response headers arrive within 300 s, and Gemini's streaming endpoint sends none until it has read the
// prompt; PR B's 267 KB diff failed at exactly 300 s twice (2026-11-06). Node exposes no knob for that
// without the undici package, and this repo adds no dependencies. node:http(s) has no such timeout, so only
// the caller's timeoutMs (via signal) bounds the request. It returns the small part of Response that run()
// uses: ok, status and text().
export const nodeFetch = async (url, { method = 'GET', headers = {}, body, signal } = {}) => {
  const u = new URL(url)
  const { request } = await import(u.protocol === 'http:' ? 'node:http' : 'node:https')
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const req = request(u, { method, headers })
    const onAbort = () => req.destroy(abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e) })
    req.on('response', (res) => {
      const done = new Promise((ok, fail) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => { signal?.removeEventListener('abort', onAbort); res.complete ? ok(Buffer.concat(chunks).toString('utf8')) : fail(new Error('the response ended before it was complete')) })
        res.on('aborted', () => fail(new Error('the response was aborted mid-stream')))
        res.on('error', fail)
        req.on('error', fail)
      })
      done.catch(() => {}) // observed by text(); never an unhandled rejection
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: () => done })
    })
    req.end(body)
  })
}
export const defaultFetch = nodeFetch

export const endpoint = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`

export const parseSse = (text) => {
  const chunks = []
  let finish = null
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (!payload || payload === '[DONE]') continue
    let event
    try { event = JSON.parse(payload) } catch { continue }
    for (const cand of (event && event.candidates) || []) {
      finish = (cand && cand.finishReason) || finish
      for (const part of (cand && cand.content && cand.content.parts) || []) if (typeof part.text === 'string') chunks.push(part.text)
    }
  }
  return { text: chunks.join(''), finish }
}

// Node's fetch reports every transport failure as "fetch failed" (or "terminated") and puts the reason in
// e.cause, e.g. UND_ERR_HEADERS_TIMEOUT. Name it, or a timeout and a refused connection read the same.
// The caller's result() redacts the whole message, cause included.
const describe = (e) => {
  const base = (e && e.message) || String(e)
  const c = e && e.cause
  if (!c) return base
  return `${base} (cause: ${[c.code, c.message].filter(Boolean).join(' ') || String(c)})`
}

export const run = async ({ prompt, timeoutMs, fetchImpl = defaultFetch, env = process.env, diffBytes, model = DEFAULT_MODEL, spawnSyncImpl, lstatImpl }) => {
  const loaded = loadKey({ env, spawnSyncImpl, lstatImpl })
  const key = loaded.key
  const redact = (s) => (key ? String(s).split(key).join('[redacted]') : String(s))
  const result = (o) => ({ exitCode: 1, truncated: false, timedOut: false, ...o, stdout: redact(o.stdout ?? ''), stderr: redact(o.stderr ?? '') })
  if (loaded.error) return result({ exitCode: 2, stderr: loaded.error })
  const size = diffBytes ?? Buffer.byteLength(prompt, 'utf8')
  if (size > MAX_DIFF_BYTES) return result({ exitCode: 2, stderr: `review input (diff plus any promise context) is ${size} bytes, over the ${MAX_DIFF_BYTES} cap - review it in parts` })

  const ac = new AbortController()
  let timedOut = false
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs) : null
  try {
    let res
    try {
      res = await fetchImpl(endpoint(model), {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0 } }),
        signal: ac.signal,
      })
    } catch (e) {
      return result({ timedOut, stderr: `gemini request failed: ${describe(e)}` })
    }
    let text
    try { text = await res.text() } catch (e) {
      return result({ timedOut, stderr: `gemini stream dropped: ${describe(e)}` })
    }
    if (!res.ok) return result({ timedOut, stderr: `gemini HTTP ${res.status}: ${text.slice(0, 300)}` })
    const { text: answer, finish } = parseSse(text)
    if (finish === 'STOP') return result({ exitCode: 0, stdout: answer, timedOut })
    if (finish === 'MAX_TOKENS') return result({ exitCode: 0, stdout: answer, truncated: true, timedOut, stderr: 'gemini stopped at MAX_TOKENS' })
    const why = finish === null ? 'the stream closed before reporting a finish reason' : `finishReason is ${finish}`
    return result({ timedOut, stderr: `gemini answer incomplete: ${why}` })
  } finally {
    clearTimeout(timer)
  }
}
