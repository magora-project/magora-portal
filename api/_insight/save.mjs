// Writes an insight through one of the service_role-only insight RPCs.
// Never throws: a failed save is logged (rpc name and status only, never the key or the
// insight text) and reported as false, so the caller can still answer its own request.
// Never falls back to the anon key, which these RPCs no longer accept.
export async function saveInsight(rpcName, args) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) {
    console.error(`saveInsight ${rpcName}: SUPABASE_SERVICE_ROLE_KEY is not set; insight not saved`)
    return false
  }
  try {
    const res = await fetch(`${process.env.VITE_SUPABASE_URL}/rest/v1/rpc/${rpcName}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify(args),
    })
    if (!res.ok) {
      console.error(`saveInsight ${rpcName}: rpc returned ${res.status}`)
      return false
    }
    return true
  } catch (e) {
    console.error(`saveInsight ${rpcName}: fetch failed (${e?.name || 'error'})`)
    return false
  }
}
