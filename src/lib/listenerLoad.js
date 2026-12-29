// Reads the current user's listener profile and applies only the newest read, labelled with its
// owner. After a switch the last applied result is still the old user's, so read it with ownedValue
// (./followState.js). No React or Supabase import: the read is passed in, so node:test can run this.

import { startOwnedLoad } from './followState.js'

// read(userId) returns a promise of the profile. apply receives { owner, value }, with a null value
// when the read throws or rejects.
export function createListenerLoader(read, apply) {
  let userId = null
  let cancel = () => {}

  // Cancels the pending read and starts one for the current user. The promise resolves once the
  // result is applied, or at the cancel.
  function start() {
    cancel()
    if (userId === null) return Promise.resolve()
    return new Promise(resolve => {
      const owner = userId
      const stop = startOwnedLoad(owner, () => read(owner), state => { apply(state); resolve() })
      cancel = () => { stop(); resolve() }
    })
  }

  return {
    // Makes userId (or null) current, and reads again even if it has not changed.
    setUser(next) {
      userId = next
      start()
    },
    refresh: () => start(),
    // Whether id is the current user. Changes as soon as setUser is called, before any profile is
    // applied. False for null.
    isCurrent: id => id !== null && id === userId,
  }
}
