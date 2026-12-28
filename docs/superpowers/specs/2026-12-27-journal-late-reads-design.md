# A journal page shows only its own journal

- **Date:** 2026-12-27
- **Status:** design approved by David 2026-12-27 (option 1 below)
- **Issues:** #156, #151
- **Lane:** Specced. Depth: `subtle-correctness` (`AGENTS.md`: concurrency). No migration, no `api/`
  change. No control file, unless a lint count falls (§7).

## 1. Problem

All of this is in `src/pages/JournalPage.jsx`, and confirmed by reading the code, not reproduced at runtime.
One `JournalPage` instance serves every `/journal/:handle`, and its reads do not cancel.

**The wrong journal (#156)**

- **Late profile read.** On `/journal/me`, if the session changes from user A to user B while A's profile
  read is pending, the response can send B to A's journal. Moving from one handle to another while the
  first read is pending can show the first journal at the second address.
- **Late Listens read.** After a move from journal X to Y, X's profile stays in state until Y's arrives. If
  X's Listens read finishes in between, it sets `loading` to false, and X shows at Y's address. Cancelling
  that read when `profile` changes does not help, because `profile` is still X's.
- **State left over.** X's listening posts and follower count stay on Y's page until Y's own reads finish.
- **Late claim.** If the account changes while a claim is being saved, the claim's `navigate` can send the
  new user to the old user's journal.

**The follow button (#151)**

- A follow read that the database answered before a Follow or Unfollow click, but that arrives after the
  click's write succeeded, sets the button back to the old value. The stored follow is correct.

## 2. Requirements

- **R-1** In every render, the profile, Listens, listening posts, follower count, error and "not found"
  state come from reads for the journal in the current address. On `/journal/me` they belong to the current
  user.
- **R-2** A profile, Listens, listening-post or follower-count read that finishes after its effect was
  cleaned up changes no state.
- **R-3** A profile read or a claim that finishes after its page instance is unmounted does not navigate.
- **R-4** When a Follow or Unfollow write succeeds and its result applies, every follow read started before
  that moment is dropped. A read started later applies as usual.
- **R-5** A failed Follow or Unfollow write drops no read.
- **R-6** When the auth session refreshes for the same user on the same journal, the page keeps its
  instance and reads the profile again, as today.
- **R-7** The queries sent for a visitor who stays on one journal are the same as today.

## 3. Options

1. **A new page instance for each journal, and cancel late reads (chosen).** A React `key` clears all of
   the old journal's state at once (R-1), and cleanup covers a second read within one instance.
2. Label each piece of state with its journal, as #144 did for follows. Needs a label on the profile,
   Listens, posts, count, `loading`, error and "not found" state.
3. Cancel only, as #156 suggests. Leaves the late Listens read and the state left over.

## 4. Design

### 4.1 One instance per journal

The current component becomes `Journal`, not exported. The default export `JournalPage` is a wrapper that
reads the handle and the user, and renders `<Journal key={…} />`. For the handle `me` the key is `me:`
followed by the user id, or by nothing when signed out. For any other handle it is `handle:` followed by the
lowercased handle. Both forms have a prefix because the address can hold any text, not only a valid handle:
without one, `/journal/me:<user id>` would share a key with `/journal/me`.

A change of user on another person's journal does not change the key: the journal is the same, and the
follow state is already labelled with its viewer.

### 4.2 Cancelled reads

Each of the four effects (profile, Listens, listening posts, follower count) has its own `cancelled` flag,
set in its cleanup and checked after each await and in the profile effect's `catch`, before any `setState`
or warning. This is the pattern `useJournalFollowStatus` uses.

`loading` cannot stay true because of a cancelled read. When the profile effect is cleaned up in a live
instance, it runs again and settles `loading` itself. The Listens effect is cleaned up only when `profile`
changes: with a handle, its next run settles `loading`; without one, the profile effect has already set it
to false.

### 4.3 Navigation

React can run an ordinary effect's cleanup shortly after the commit that removed the page, so the
`cancelled` flag alone leaves a gap for `navigate`. A `mountedRef`, set to true and false by a
`useLayoutEffect` and its cleanup, closes it: that cleanup runs inside the commit. It is checked, with
`cancelled`, before the `navigate` that follows the profile read on `/journal/me`, and alone before the one
that ends a claim.

After a successful claim, `refreshListener` can make the profile effect navigate to the new journal first.
Skipping the claim's own `navigate` is then correct, because both go to the same address. A user who left
`/journal/me` while the claim was being saved is no longer pulled to the new journal.

### 4.4 Follow reads

`createFollowReads(apply)` in `src/lib/followState.js` tracks the pending follow read:

- `read(owner, load)` cancels the pending read, starts a new one with `startOwnedLoad(owner, load, apply)`,
  and returns a function that cancels only that read.
- `settle(owner, value)` cancels the pending read, then calls `apply({ owner, value })`.

`Journal` creates one per instance with a lazy `useState` initializer, from `setFollow`. The follow effect
returns `read(…)`. In `toggleFollow`, `setFollowingIfCurrent` keeps its check that the clicked pair is still
the current one, and calls `settle` where it calls `setFollow` today. It runs only after a write succeeds
(R-5).

## 5. Costs accepted

- **Leaving and returning during a click.** If a visitor clicks Follow, moves to another journal, and
  returns before the write finishes, the new instance can read the follow before the write and never see its
  result. The button then says "Follow" until the next read. This gives up part of R-6 of the #144 spec
  (`2026-12-26-follow-list-race-design.md`) for a change of journal; it still holds for a change of viewer.
- **Insight text.** The state of an insight being generated is lost on a move to another journal. The
  server still saves the text where it does today.
- **Claim form.** Text typed into the claim form is cleared when the user changes. It belonged to the
  previous user.

## 6. Out of scope

- A slow follower-count read that overwrites the count just after a click.
- A click made before the first follow read finishes. The button says "Follow" until then, as today.
- A claim submitted by one user and saved for another: `handleClaimSubmit` takes the user from
  `getSession()` after the click (also out of scope in the #150 spec).
- `getListenerByHandle` and `getListenerByUser` return null for a failed read, so a failure shows as "not
  found" or as no profile.
- `NodePage`, and #152.

## 7. Testing

`node:test` covers `createFollowReads` in `src/lib/followState.test.mjs`, with reads the test releases by
hand:

- a read that finishes after `settle` changes nothing, for a follow and for an unfollow;
- a read that rejects after `settle` changes nothing;
- a read started after `settle` applies;
- without `settle`, a pending read applies;
- a second `read` drops the first, and the first one's cancel function does not cancel the second;
- a null owner reads nothing, and still drops the pending read.

The repo has no React renderer and this adds none (`package.json` is a control file), so §4.1 to §4.3 and the
calls in `toggleFollow` have no automated test. Review reads them, and the visual comparison on the PR head
(current brand) must be 32/32 `ok`.

If a lint rule's count falls, `.github/lint-baseline.json` is lowered in the same PR, as `AGENTS.md`
requires, and the PR names that control file. A count must not rise.

## 8. Delivery

One PR, `subtle-correctness`, `specced`, that closes #156 and #151.
