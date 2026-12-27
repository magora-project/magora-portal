# The listener profile belongs to the signed-in user

- **Date:** 2026-12-27
- **Status:** design approved by David 2026-12-27 (option 1 below, with the handle prompt and navbar
  changes)
- **Issue:** #150
- **Lane:** Specced. Depth: `subtle-correctness` (`AGENTS.md`: concurrency). No migration, no `api/`
  change, no control file.

## 1. Problem

`refreshListener` in `src/lib/auth.jsx` awaits `getListenerByUser(userId)`, then calls `setListener`
without checking that `userId` is still the signed-in user. Confirmed by reading the code, not reproduced
at runtime:

- **Late response.** If user A signs out, or the session changes to user B, while A's read is pending,
  A's response can put A's profile into the signed-out session, or over B's.
- **Direct switch.** If the session goes from A to B with no signed-out step, `listener` stays A's until
  B's read finishes.
- **Refresh from an old render.** The `refreshListener` in the context closes over the `user.id` of the
  render it came from. A profile save that finishes after a switch to B reads A's profile again.
- **Overlapping reads for one user.** Each auth event starts a read. One that started before a profile
  save and finishes after the save's own refresh restores the old profile.

`ProfileEditorModal` has a related fault. It copies `listener` into its form state when it opens, and saves
to the session's user. `AccountMenu`, which renders it, stays mounted through a direct switch, so a save
after one writes A's name, bio, region and avatar path to B's row.

## 2. Requirements

- **R-1** A profile read that finishes after its user is no longer current, or after a newer read has
  started, changes nothing.
- **R-2** In every render, `listener` is null unless it was loaded for the current `user.id`.
- **R-3** When the auth session refreshes for the same user (the same `id`), the profile is read again, as
  today, and the profile already loaded stays in use until the new one arrives.
- **R-4** `refreshListener()` reads the profile of the user who is current when it is called, whichever
  render it came from. With no current user it reads nothing.
- **R-5** The promise `refreshListener()` returns always resolves. If its read is applied, it resolves
  after that. If its read is cancelled, it resolves at the cancel.
- **R-6** A failed read gives a null `listener`, as today. A read whose promise rejects does the same, and
  causes no unhandled rejection.
- **R-7** The handle prompt shows only to the user it was opened for, only after a profile read for that
  user has been applied, and only if the applied profile has no handle. It still closes on sign-out. A
  failed read counts as a profile with no handle, as today, so after one the prompt can still show to a
  user who has a handle.
- **R-8** When the signed-in user changes, an open account menu and profile editor close. Unsaved edits in
  the editor are lost. A session refresh for the same user closes neither.
- **R-9** The context's shape, and the queries sent while the user does not change, are the same as today.

## 3. Options

1. **Label the profile with its user, and apply only the newest read (chosen).** Meets R-1 to R-6 with the
   helpers #155 added.
2. Drop late responses only. Leaves the direct switch (R-2).
3. Remount the app when the user changes. Discards an in-progress Listen recording and page state at every
   sign-in.

## 4. Design

### 4.1 `src/lib/listenerLoad.js`

A plain module with no React and no `supabase` import (the read is an argument), so `node:test` can run it.
It imports `startOwnedLoad` from `./followState.js`.

`createListenerLoader(read, apply)` holds the current user id (null at first) and the cancel function of
the pending read, and returns:

- `setUser(userId)`: cancels the pending read and makes `userId` (a string, or null) current. If it is not
  null, starts a read for it, even when the id has not changed (R-3). It starts the read before returning,
  as today.
- `refresh()`: cancels the pending read, starts one for the current user, and returns the promise of R-5.
  With no current user it returns a resolved promise and reads nothing.

A read is `startOwnedLoad(userId, () => read(userId), apply)`, so `apply` receives `{ owner, value }`, with a
null value when the read throws or rejects (R-6). Cancelling also resolves the promise of a `refresh()`
whose read is cancelled, so a form that awaits it cannot stay busy.

### 4.2 `AuthProvider`

- The listener state starts null and holds `{ owner, value }`. One loader is created per provider with a
  lazy `useState` initializer, from `getListenerByUser` and the state setter.
- `getSession()` and `onAuthStateChange` call `loader.setUser(authUser?.id ?? null)` where they call
  `refreshListener` or `setListener(null)` today. The effect's cleanup also calls `loader.setUser(null)`.
- `listener` is derived in render: `ownedValue(state, user?.id ?? null, null)`.
- When an auth event has no user, the callback also sets the listener state to null, as today. Otherwise
  the same user signing in again would see, and could edit and save, the profile from before the sign-out.
- The context's `refreshListener` is `loader.refresh`.
- `handlePromptOpen` becomes `handlePromptFor`, a user id or null. `promptHandleClaim` sets it to the
  `user?.id ?? null` of the render it came from, and only if that user is still current, so a call that
  finishes after a switch neither prompts the new user nor closes a prompt the new user has open. The
  current user is the last committed one, held in a ref set by `useLayoutEffect`. The prompt shows when `user` exists, `handlePromptFor === user.id`, the listener state's
  `owner` is `user.id` (a read for this user has been applied) and `listener` has no handle. Today it also
  shows while the first read is pending. Sign-out sets `handlePromptFor` to null, as it sets
  `handlePromptOpen` to false today. Dismissal does too, but only while it still holds the user the prompt
  was shown to: a claim that finishes after a switch also dismisses.
- Those three prompt rules (request, dismiss, show) are pure functions in `src/lib/handlePrompt.js`, a
  module with no React, so `node:test` can run them: `requestPrompt(promptFor, userId, currentUserId)`,
  `dismissPrompt(promptFor, userId)` and `showsPrompt(promptFor, userId, listenerState)`.

### 4.3 Navbars

`Navbar` and `NavbarV4` render `<AccountMenu key={user.id} …>`. A new id mounts a new menu, which closes the
old menu and its editor (R-8).

### 4.4 What callers see

Between a direct switch and the end of B's read, `listener` is null, as it already is after a normal
sign-in. Every reader already handles null. `ownedValue` returns the same object until a new read is
applied, so effects that depend on `listener` do not run more often.

## 5. Testing

The repo has no React renderer and this adds none (`package.json` is a control file). `node:test` covers
`listenerLoad.js` with reads the test releases by hand, using `ownedValue` for what a render would show:

- sign-out while a read is pending: the late result is not applied;
- A to B, with A finishing before B and after B: the profile is B's, and is null for B until B's arrives;
- the same user set again: the old profile is used until the new one is applied;
- two overlapping reads for one user, with the older finishing last: the newer one stays;
- `refresh()` after a switch from A to B reads B, not A;
- `refresh()` resolves after its result is applied, and resolves when cancelled by a newer read, a switch
  and a sign-out;
- `refresh()` with no user reads nothing and resolves;
- a read that rejects or throws applies a null value and `refresh()` resolves; after a cancel it applies
  nothing.

It also covers `handlePrompt.js`: a request from the current user, and a late one from an earlier user; a
dismissal by the user the prompt was shown to, and by an earlier one; and when the prompt shows, including
not before this user's own profile has been read, and not to a user with a handle.

The wiring in `auth.jsx` and the navbars is not covered by these tests. Review reads it, and the visual
comparison on the PR head (current brand) must be 32/32 `ok`.

## 6. Out of scope

- `JournalPage`'s `loadProfile`, which has the same kind of race and can send B to A's journal: filed as
  #156.
- A save already in flight when the user changes: `ProfileEditorModal` and the `JournalPage` claim form
  take the user from `getSession()` after the click.
- The order of `getSession()` and the first auth event at startup, which decides `user` itself.
- Keeping the last profile, showing an error, or telling a failed read from a user with no profile:
  `getListenerByUser` returns null for both.
- #151 and #152.

## 7. Delivery

One PR, `subtle-correctness`, `specced`, that closes #150.
