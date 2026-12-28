// Follow reads that can be cancelled and are labelled with the viewer they were read for, so one
// viewer's follows are never shown to another. No imports: the Supabase client is passed in, so
// node:test can run this.

// Calls load(isCurrent) and applies { owner, value } when it settles, unless cancelled first. A load
// that throws or rejects applies a null value. A null owner loads nothing. Returns the cancel function.
export function startOwnedLoad(owner, load, apply) {
  if (owner === null) return () => {}
  let current = true
  new Promise(resolve => resolve(load(() => current))).then(
    value => { if (current) apply({ owner, value }) },
    () => { if (current) apply({ owner, value: null }) },
  )
  return () => { current = false }
}

// Tracks the pending follow read. read(owner, load) drops the pending one, starts another and returns
// its cancel function. settle(owner, value) applies a value that has been written: it drops the pending
// read first, because the database may have answered that read before the write.
export function createFollowReads(apply) {
  let cancelPending = () => {}
  return {
    read(owner, load) {
      cancelPending()
      const cancel = startOwnedLoad(owner, load, apply)
      cancelPending = cancel
      return cancel
    },
    settle(owner, value) {
      cancelPending()
      apply({ owner, value })
    },
  }
}

// The loaded value if it belongs to `owner`, otherwise `fallback`. A loaded false is a value.
export function ownedValue(state, owner, fallback) {
  if (owner === null || state === null || state.owner !== owner || state.value === null) return fallback
  return state.value
}

// The nodes whose journals the viewer follows. RLS returns only the viewer's own rows.
export async function loadFollowedNodeIds(client) {
  const { data } = await client.from('journal_follows').select('node_id')
  return (data || []).map(r => r.node_id)
}

// The handles of the Listeners (people) the viewer follows. The second query is skipped when there
// are no ids, or when the load was cancelled during the first.
export async function loadFollowedHandles(client, isCurrent) {
  const { data } = await client.from('listener_follows').select('followed_id')
  const ids = (data || []).map(r => r.followed_id)
  if (ids.length === 0 || !isCurrent()) return []
  const { data: ls } = await client.from('listeners').select('handle').in('id', ids)
  return (ls || []).map(l => l.handle).filter(Boolean)
}

// Whether the user follows this profile's journal.
export async function loadIsFollowing(client, profileId, userId) {
  const { data } = await client.from('listener_follows').select('followed_id')
    .eq('followed_id', profileId).eq('user_id', userId).maybeSingle()
  return !!data
}
