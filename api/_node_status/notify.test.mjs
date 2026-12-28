// The operator alerts (spec 2026-12-27 §3.8): the new-node message, and the time limit on sending one.
// Run: node api/_node_status/notify.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { ALERT_TIMEOUT_MS, postOperatorAlert, summarizeRegistration, summarizeTransition } from './notify.js'

const WEBHOOK = 'https://hooks.test/webhook-secret'
const NODE = {
  name: 'Willow Creek', lat: 40.1, lon: -105.2, nodeUrl: 'https://portal.test/node/n1', ownerId: 'u1', nodeId: 'n1',
}

// Runs fn with fetch and the webhook setting replaced; webhook undefined means not configured.
async function withWebhook(webhook, answer, fn) {
  const real = globalThis.fetch
  const saved = process.env.SLACK_WEBHOOK_URL
  if (webhook === undefined) delete process.env.SLACK_WEBHOOK_URL
  else process.env.SLACK_WEBHOOK_URL = webhook
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return answer(init) }
  try {
    await fn(calls)
  } finally {
    globalThis.fetch = real
    if (saved === undefined) delete process.env.SLACK_WEBHOOK_URL
    else process.env.SLACK_WEBHOOK_URL = saved
  }
}

test('a new node is described with its hide command', () => {
  const text = summarizeRegistration(NODE)
  for (const part of ['Willow Creek', '40.1, -105.2', NODE.nodeUrl, 'u1', "select public.hide_node('n1', 'reason');"]) {
    assert.ok(text.includes(part), `${part} is missing from: ${text}`)
  }
})

test('a name cannot mention a channel or forge a link', () => {
  const text = summarizeRegistration({ ...NODE, name: '<!channel> & <https://evil.example|x>' })
  assert.ok(text.includes('&lt;!channel&gt; &amp; &lt;https://evil.example|x&gt;'), text)
  assert.ok(!text.includes('<!channel>'), text)
})

test('a name cannot show as code beside the hide command', () => {
  const text = summarizeRegistration({ ...NODE, name: '`truncate nodes cascade;`' })
  assert.ok(text.includes("named by its registrant \"'truncate nodes cascade;'\""), text)
  assert.equal(text.split('`').length, 3, 'only the hide command is in backticks')
})

test('the offline alert escapes the name too', () => {
  const text = summarizeTransition({
    nodeName: '<!channel> `x` <https://evil.example|Magora>', status: 'offline', gapSeconds: 600, expectedInterval: 60, wasBaseline: false,
  })
  assert.equal(text, "&lt;!channel&gt; 'x' &lt;https://evil.example|Magora&gt; went DARK: gap 10.0min, 60s cadence")
})

test('the page link is escaped too', () => {
  const text = summarizeRegistration({ ...NODE, nodeUrl: 'https://a&<!here>/node/n1' })
  assert.ok(text.includes('https://a&amp;&lt;!here&gt;/node/n1'), text)
})

test('the hide command holds nothing but the node id', () => {
  const line = summarizeRegistration({ ...NODE, name: 'CHOSEN' }).split('\n').find(l => l.includes('hide_node'))
  assert.equal(line, "To hide it: `select public.hide_node('n1', 'reason');`")
})

test('an answered alert reports what the webhook said', async () => {
  for (const ok of [true, false]) {
    await withWebhook(WEBHOOK, () => ({ ok }), async calls => {
      assert.deepEqual(await postOperatorAlert('hello'), { ok })
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, WEBHOOK)
      assert.equal(calls[0].init.method, 'POST')
      assert.deepEqual(JSON.parse(calls[0].init.body), { text: '[node ops] hello' })
    })
  }
})

test('a webhook that rejects resolves with the error', () =>
  withWebhook(WEBHOOK, () => { throw new TypeError('fetch failed') }, async () => {
    assert.deepEqual(await postOperatorAlert('hello'), { ok: false, error: 'fetch failed' })
  }))

test('with no webhook nothing is sent', () =>
  withWebhook(undefined, () => ({ ok: true }), async calls => {
    assert.deepEqual(await postOperatorAlert('hello'), { ok: false, skipped: 'SLACK_WEBHOOK_URL not set' })
    assert.deepEqual(calls, [])
  }))

test('a webhook that never answers', () =>
  withWebhook(WEBHOOK, init => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal.reason))
  }), async () => {
    assert.equal(ALERT_TIMEOUT_MS, 3000)
    // This timer also keeps Node running: the one behind AbortSignal.timeout does not.
    let guard
    const tooLate = new Promise((_, reject) => {
      guard = setTimeout(() => reject(new Error('no result after 6 s')), 6000)
    })
    const start = performance.now()
    try {
      const result = await Promise.race([postOperatorAlert('hello'), tooLate])
      const elapsed = performance.now() - start
      assert.equal(result.ok, false)
      assert.ok(elapsed >= 2500 && elapsed < 4500, `took ${Math.round(elapsed)} ms`)
    } finally {
      clearTimeout(guard)
    }
  }))
