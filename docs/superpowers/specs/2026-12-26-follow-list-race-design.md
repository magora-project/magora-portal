# Follow state belongs to one viewer

- **Date:** 2026-12-26
- **Status:** design approved by David 2026-12-26 (option 1 below, with the `JournalPage` fix)
- **Issue:** #144
- **Lane:** Specced. Depth: `subtle-correctness` (`AGENTS.md`: concurrency). No migration, no `api/`
  change, no control file.

## 1. Problem

`src/lib/useTodayFeed.js` loads two follow lists in effects on `[user]`: `journal_follows` into
`followedIds`, and `listener_follows` then `listeners` into `followedHandles`. Confirmed by reading the
code, not reproduced at runtime:

- **Late response.** Neither effect cancels. If viewer A signs out, or the session changes to viewer B,
  while A's read is pending, A's response overwrites the current lists.
- **Direct switch.** If the session goes from A to B with no signed-out step, A's lists stay in state
  until B's reads finish. Cancelling alone does not fix this.

`src/pages/JournalPage.jsx` has both faults in its "is the viewer following this journal?" effect on
`[profile, user]`, and there the profile can change as well as the viewer. Its `toggleFollow` also sets
`following` after an await, so a toggle that finishes after either changes writes to the wrong pair.

## 2. Requirements

- **R-1** A follow read that finishes after its viewer (or, on `JournalPage`, its profile) is no longer
  current changes nothing.
- **R-2** In every render, follow state that was not loaded for the current viewer (and profile) counts as
  empty: no followed nodes, no followed handles, not following.
- **R-3** When the auth session refreshes for the same viewer (a new `user` object, the same `id`), the
  lists are read again, as today, and the values already loaded stay in use until the new ones arrive.
- **R-4** A failed follow read gives an empty list, or not following, as today. A read whose promise
  rejects does the same, and causes no unhandled rejection.
- **R-5** `useTodayFeed`'s return value and the queries sent for a viewer who does not change are the same
  as today.
- **R-6** A `JournalPage` toggle that finishes while a different viewer or profile is current does not
  change `following`. If the pair it was clicked for is current when it finishes, its result applies, even
  if another pair was current in between (A to B to A): the write succeeded for that pair, so the result
  is true of it, and dropping it could leave a value read before the write.

## 3. Options

1. **Cancel, and label the state with its owner (chosen).** Meets R-1 to R-3.
2. Cancel only, as #144 suggests. Leaves the direct switch (R-2).
3. Cancel, and clear when `user.id` changes. The first render after a switch still shows the old lists
   (R-2), and depending on the id alone stops the same-viewer refresh (R-3).

## 4. Design

### 4.1 `src/lib/followState.js`

A plain module with no React import and no `supabase` import (the client is an argument), so `node:test`
can run it.

- `startOwnedLoad(owner, load, apply)` returns a cancel function.
  - `owner` is a string, or null when there is nothing to load. With null it calls neither function.
  - Otherwise it calls `load(isCurrent)` at once, where `isCurrent()` is false after cancel. When the
    load resolves, and only if not cancelled, it calls `apply({ owner, value })`. If the load throws or
    rejects, and only if not cancelled, it calls `apply({ owner, value: null })`.
- `ownedValue(state, owner, fallback)` returns `state.value` when `owner` is not null, `state` is not null,
  `state.owner === owner` and `state.value` is not null; otherwise `fallback`.
- `loadFollowedNodeIds(client)` sends today's `journal_follows` query and resolves to the node ids.
- `loadFollowedHandles(client, isCurrent)` sends today's `listener_follows` query, then today's
  `listeners` query, and resolves to the non-empty handles. It sends no second query when there are no
  ids, or when `isCurrent()` is false after the first.
- `loadIsFollowing(client, profileId, userId)` sends `JournalPage`'s current query and resolves to a
  boolean.

A query result with an `error` has null `data`, so each loader resolves to its empty value (R-4).

### 4.2 `useTodayFeed`

- The two states start as null and hold `{ owner, value }`, with `owner` the viewer's `user.id`.
- Each effect stays on `[user]` (R-3) and returns the cancel function from `startOwnedLoad`.
- `followedIds` and `followedHandles` are derived in render with `ownedValue(state, user?.id ?? null, NONE)`,
  where `NONE` is one module-level empty array. `showFeedTabs` and `buildFeedItems` read those, unchanged.

Signing out needs no clearing: with no viewer, `ownedValue` returns the fallback.

### 4.3 `JournalPage`

- The follow state holds `{ owner, value }`, with `owner` the string `<user.id>:<profile.id>`, or null
  unless both exist. The effect stays on `[profile, user]` and uses `startOwnedLoad`; `following` is
  derived with `ownedValue(state, owner, false)`.
- `toggleFollow` captures the owner when clicked. After its write succeeds, it sets `following` only if
  that owner equals the current one when it finishes. The current owner is the last committed one, held in
  a ref set by `useLayoutEffect`, which runs inside the commit, so no response can be handled between a
  committed change and the ref's update. The check compares owners, not whether a change happened in
  between (R-6). The writes it sends and its busy flag do not change.

## 5. Testing

The repo has no React renderer and this adds none (`package.json` is a control file). `node:test` covers
`followState.js` with fake loads and a fake client whose responses the test releases by hand:

- viewer signs out while a load is pending: the late result is not applied;
- A to B, with A finishing after B: the state is B's;
- A to B before B finishes: `ownedValue` for B is the fallback while the state is still A's;
- same viewer loaded again: the old value is used until the new one is applied;
- a load that rejects or throws applies the empty value, and after cancel applies nothing;
- `loadFollowedHandles` cancelled between its queries does not send the second;
- each loader's normal, empty and error results, and the table, columns and filters it queries.

The hook and page wiring is not covered by these tests. Review reads it, and the visual comparison on the
PR head (current brand) must be 32/32 `ok`.

## 6. Out of scope

- `refreshListener` in `src/lib/auth.jsx`, which has the same kind of race: filed as its own issue, #150.
- `NodePage`: `useJournalFollowStatus` already cancels. Its value during a direct switch, its toggle and
  the follower counts on both pages are unchanged.
- Showing an error, or keeping the last list, when a follow read fails.

## 7. Delivery

One PR, `subtle-correctness`, `specced`, that closes #144.
