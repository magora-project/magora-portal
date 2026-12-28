# The journal page navigates only for the current user and address

- **Date:** 2026-12-28
- **Status:** design approved by David 2026-12-28 (option 1 below). Amended the same day, with David's
  approval, after the review of the implementation: R-1, §4.3 and §7 now allow for the page's own navigation
- **Issue:** #165. Follows `2026-12-27-journal-late-reads-design.md` (#156, #151)
- **Lane:** Specced. Depth: `subtle-correctness` (`AGENTS.md`: concurrency). No migration and no `api/`
  change. No control file, unless a lint count falls (§7).

## 1. Problem

On `/journal/me`, `Journal` in `src/pages/JournalPage.jsx` sends the user to their own journal in three
places: when `listener` already has a handle, after `getListenerByUser` answers, and after a claim is saved.
The last two are guarded by `mountedRef`, and the second also by `cancelled`. Both guards change when React
commits. The signed-in user and the browser's address change before that:

- **Late profile read.** A's read is pending. The session changes to B, or A clicks a link, and the read
  answers before React commits. The page navigates to A's journal, over B's page or over the click.
- **Claim.** `handleClaimSubmit` waits for `refreshListener()`. When the session changes or ends during that
  wait, `setUser` in `createListenerLoader` cancels the refresh, which resolves it at once. The claim then
  continues before React commits and navigates to the old user's journal. This needs no particular timing
  beyond the change arriving during the refresh. A link click has the same gap as the profile read.
- **Profile already loaded.** The effect that sees `listener.handle` runs after the commit, so the user or
  address can have changed since. By reading only.

The first two were reproduced on `main` at `e835962`, in headless Chromium with Supabase stubbed (§7).

React applies an address change as a transition, after more urgent updates, so the gap after a click is
longer than after a change of user.

## 2. Requirements

- **R-1** The page navigates to a user's journal only if that user is still the signed-in user the app was
  last told about, and the browser's path is still the one the page rendered for. The two navigations that
  follow a profile (§4.3) are also allowed when the browser's path is already that user's journal.
- **R-2** R-1 holds in all three places, from the moment the auth callback runs or the router changes the
  address, not from React's next commit.
- **R-3** When nothing has changed, each of the three navigates as today.
- **R-4** A skipped navigation never leaves the page on "Loading journal…".
- **R-5** The queries sent when nothing changes are the same as today.

## 3. Options

1. **Check the live user and address just before navigating (chosen).**
2. Store the result and navigate from the next render. Covers a change of user, but not a click: the
   redirect commits before the clicked page does.
3. Accept the gap and close #165.

## 4. Design

### 4.1 The live user

`createListenerLoader` in `src/lib/listenerLoad.js` keeps the current user id, set by `setUser` before it
cancels the pending read. It gains `isCurrent(id)`: true when `id` is not null and is that user id.

`AuthProvider` passes it on as `isCurrentUser` in the context value. The default context's version returns
false. Nothing else in `src/lib/auth.jsx` changes.

### 4.2 The live address

`Journal` compares `window.location.pathname` with the `pathname` from `useLocation()` in the render that
started the work. React Router's browser history changes the first before it tells React, and reads the
second from it, so the two strings are equal until the address changes.

### 4.3 The three places

One function in `Journal`, `canOpenJournalOf(userId)`, returns whether `isCurrentUser(userId)` is true and
the two paths are equal.

- **Profile already loaded, and after the profile read.** Both go through one step, which navigates as today
  if the profile has a handle and either of these holds:
  - `canOpenJournalOf(user.id)`;
  - `isCurrentUser(user.id)`, and the browser's path is already `/journal/<that handle>`.

  Otherwise it sets the profile and sets `loading` to false. A page that stays after a skipped navigation
  therefore shows the user's own journal in place (R-4). That can happen when an address change is undone,
  or changes only the case of the path, before React commits.

  The second condition is for the page's own navigation. After a claim, or when the two profile reads answer
  together, the browser is already at the journal while React still shows `/journal/me`, and the effect runs
  once more. Without this condition it would show the journal in place and load all of it, and the new page
  would load it again (R-5). With it, the page replaces the address with the same one, as today.
- **After a claim.** Navigate only if `mountedRef.current` and `canOpenJournalOf(uid)`, where `uid` is the
  user the claim was saved for.

The `cancelled` and `mountedRef` checks stay where they are and run first. They cover a page that was left
and opened again at the same address.

## 5. Costs accepted

- After an address change that is undone before React commits, the user's own journal can show at
  `/journal/me` instead of at its own address. The content is the same.
- If a claim's navigation is skipped, the address change is undone, and the listener refresh also failed,
  the claim form stays on screen for a claim that was saved. A second submission is rejected.

## 6. Out of scope

- #166 and #167.
- A claim submitted by one user and saved for another (also out of scope in the #150 and #156 specs).
- Navigation anywhere else, and any other change to sign-in.
- The time between a session change at Supabase and its callback in the app.

## 7. Testing

`node:test`, in `src/lib/listenerLoad.test.mjs`, covers `isCurrent`:

- true for the user last set, and false for another user;
- false for null, both before any user is set and after a sign-out;
- when `setUser` changes the user during a pending `refresh`, the code after that `refresh` sees the new
  user as current and the old one as not.

The page has no automated test, because the repo has no React renderer and this adds none (`package.json` is
a control file). A one-off script outside the repo runs the real page, router and auth context in headless
Chromium with Supabase stubbed, with and without StrictMode. It must fail on `e835962` and pass on the PR
head:

| Case | Ends at |
|---|---|
| Profile read answers in the same task as A to B | `/journal/me` |
| Profile read answers in the same task as a link click | the clicked page |
| A to B during a claim's refresh | `/journal/me` |
| Sign-out during a claim's refresh | `/journal/me` |
| Claim's refresh answers in the same task as a link click | the clicked page |
| Address changes, the profile read answers, and the address changes back, all before React commits | own journal, not "Loading journal…" |
| Profile read, nothing changed | the user's journal |
| Claim, nothing changed; and a claim whose refresh finds no row | the new journal |

A second one-off script, set up the same way, runs the page from `e835962` and from the PR head through the
same steps and compares every query sent (R-5). The two must match, with and without StrictMode, for:
`/journal/me` with a handle, without one and signed out; another person's journal, signed in and signed
out; a claim whose refresh finds the row; and a claim whose refresh finds none. In a production build they
must also match when both profile reads answer in the same task, in either order.

The PR states the results and that the scripts are not in the repo. The visual comparison on the PR head
(current brand) must be 32/32 `ok`.

If a lint rule's count falls, `.github/lint-baseline.json` is lowered in the same PR, as `AGENTS.md`
requires, and the PR names that control file. A count must not rise.

## 8. Delivery

One PR, `subtle-correctness`, `specced`, that closes #165.
