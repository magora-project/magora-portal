// Server-side provisioning wrapper — the ONLY path the portal uses to register a node.
//
// WHY THIS EXISTS (security remediation, 2026-08-01):
// The RegisterNode wizard used to call the provision-node Edge Function directly from the
// browser, sending the shared gate secret as `import.meta.env.VITE_PROVISION_SECRET`. The
// `VITE_` prefix is Vite's opt-in marker for "inline this into the client bundle" — so the
// secret shipped in plaintext inside /assets/index-*.js and was downloadable by anyone who
// ever loaded the portal. provision-node is deployed with gateway JWT verification OFF
// (see supabase/config.toml), so that secret was the only gate on an endpoint that creates
// auth.users rows and nodes rows without limit. Same class as the 20260725 RLS finding: the
// protection's NAME implied a gate the mechanism didn't provide.
//
// Two distinct holes are closed here:
//   1. THE SECRET IS SERVER-SIDE. PROVISION_SECRET (no VITE_ prefix — never add one) is read
//      from the Vercel environment and never leaves this function. Mirrors CRON_SECRET.
//   2. OWNERSHIP IS DERIVED, NOT DECLARED. provision-node only checks that `owner_id` is
//      present, and the wizard used to supply it from client state. With the leaked secret,
//      anyone could mint nodes owned by SOMEONE ELSE'S account — planting rows on a stranger's
//      field journal and handing them RLS-scoped write authority (nodes.owner_id → auth.users,
//      migration 20260705). Here owner_id comes from the verified caller's token and any
//      body-supplied owner_id is ignored outright.
//
// The registration limits are not here: the database enforces them (register_node), and provision-node
// answers a refusal that this endpoint passes on. After a success it posts an operator alert.
//
// Deliberately does NOT use SUPABASE_SERVICE_ROLE_KEY: it needs no privileged read, and that
// var is Production-only, so depending on it would break Preview deploys. The anon key is
// sufficient: it is used only to check the caller's session.

import { verifyCaller } from './_lib/caller.js'
import { parseRegistration } from './_lib/registration.js'
import { postOperatorAlert, summarizeRegistration } from './_node_status/notify.js'

// Tells the operators about a new node. The node already exists, so nothing that goes wrong here may keep
// its credentials from the steward. The cause is not logged: it can quote the webhook's address.
async function alertOperators(req, node, ownerId, nodeId) {
  let sent = false
  try {
    const text = summarizeRegistration({
      name: node.name,
      lat: node.lat,
      lon: node.lon,
      nodeUrl: `https://${req.headers.host}/node/${nodeId}`,
      ownerId,
      nodeId,
    })
    sent = (await postOperatorAlert(text)).ok
  } catch {
    // Reported below, like any other alert that was not sent.
  }
  if (!sent) console.error('register-node: no alert sent for new node', nodeId)
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const url = process.env.VITE_SUPABASE_URL
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY
  const provisionSecret = process.env.PROVISION_SECRET
  if (!url || !anonKey || !provisionSecret) {
    console.error('register-node: missing VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY or PROVISION_SECRET')
    return res.status(500).json({ error: 'Registration is not configured' })
  }

  const caller = await verifyCaller(url, anonKey, req, 'Sign in to register a node')
  if (caller.error) return res.status(caller.status).json({ error: caller.error })

  const { error, value: node } = parseRegistration(req.body)
  if (error) return res.status(400).json({ error })

  const upstream = await fetch(`${url}/functions/v1/provision-node`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-provision-secret': provisionSecret,
    },
    body: JSON.stringify({
      ...node,
      // Authoritative: the verified caller. Any owner_id in the request body is ignored.
      owner_id: caller.userId,
    }),
  })

  const data = await upstream.json().catch(() => ({}))
  if (!upstream.ok) {
    // Log upstream detail server-side; return the message without echoing internals.
    console.error('register-node: provision-node failed', upstream.status, data?.error)
    if (upstream.status === 401) return res.status(500).json({ error: 'Registration is not configured' })
    // A refusal has a message and a code. The platform's own errors have a code and no `error`.
    if (data?.error && data.code) return res.status(upstream.status).json({ error: data.error, code: data.code })
    return res.status(upstream.status).json({ error: data?.error || 'Provisioning failed' })
  }

  // Waited for: work left running after the response may be cut off.
  if (data?.node_id) await alertOperators(req, node, caller.userId, data.node_id)
  else console.error('register-node: provision-node answered without a node id, no alert sent')

  // Node credentials (node_id / email / password) pass straight through to the wizard, which
  // shows them once and writes them into magora-config.json. Never logged.
  return res.status(200).json(data)
}
