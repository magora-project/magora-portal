# Journal Live Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On `/journal/me`, the page sends someone to a journal only if it is still theirs and they are still on that page.

**Architecture:** `createListenerLoader` already holds the signed-in user's id from the moment sign-in changes. It gains `isCurrent(id)`, which `AuthProvider` passes on as `isCurrentUser`. `Journal` checks it, and the browser's live path, just before each of its three navigations.

**Tech Stack:** React 19, react-router-dom 7, supabase-js, `node:test` (no React renderer), the screenshot harness `scripts/visual/compare.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-28-journal-live-navigation-design.md`. Executors read both.

## Global Constraints

- The queries sent when nothing changes are the same as today (spec R-5).
- No new dependency; no control file changes, including `package.json` and `.github/lint-baseline.json`. If a lint count falls below the baseline, stop and report it: the controller lowers it in this PR (spec §7). A count must not rise.
- Never run `vite dev` or `vite preview`: they proxy `/api` to production. Use the harness.
- `cancelled` and `mountedRef` keep their present checks, which run first (spec §4.3).
- Out of scope: everything in spec §6.

## Review Focus

1. **The new check is a new function on every render, and the profile effect depends on it:** the effect would run after every render and read the profile without end. Task 2 Step 2 fixes its identity with `useCallback`; the reviewer checks it, and the browser cases would not settle.
2. **A skipped navigation leaves "Loading journal…" on screen:** the page must show the journal in place (spec R-4). Covered by the browser case `read: address changed and changed back`.
3. **The user signs out during a claim's refresh:** no navigation. Pinned for `isCurrent` in Task 1 (`code after a cancelled refresh sees the new user as current`) and by a browser case in Task 2.
4. **The same user's session refreshes during a claim:** the claim still navigates. Pinned in Task 1 (`isCurrent stays true when the same user is set again`).
5. **The page's own navigation looks like a change of address:** after a claim, the browser is at the new journal before React is, and the profile effect runs again. The journal must still load only once (spec R-5). Covered by the query comparison in Task 2 Step 8.

---

### Task 1: The live user

**Files:**
- modify: `src/lib/listenerLoad.js`
- modify: `src/lib/listenerLoad.test.mjs`
- modify: `src/lib/auth.jsx`
- command: `node src/lib/listenerLoad.test.mjs`

**Interfaces:**
- Produces: `createListenerLoader(read, apply)` also returns `isCurrent(id: string | null) -> boolean`.
- Produces: `useAuth()` also returns `isCurrentUser(id: string | null) -> boolean`, the same function on every render.

- [ ] **Step 1: Write the failing tests** in `listenerLoad.test.mjs`, with its `harness` and `tick`.
  - `isCurrent is true only for the user last set`: `setUser('a')`: `isCurrent('a') === true`, `isCurrent('b') === false`; then `setUser('b')`: `isCurrent('a') === false`, `isCurrent('b') === true`. No read is answered.
  - `isCurrent is false for null`: on a new harness, `isCurrent(null) === false`; after `setUser('a')` and `setUser(null)`, `isCurrent(null) === false` and `isCurrent('a') === false`.
  - `isCurrent stays true when the same user is set again`: `setUser('a')` twice: `isCurrent('a') === true`.
  - `code after a cancelled refresh sees the new user as current`: for each `next` of `'b'` and `null`, on a new harness: `setUser('a')`, then `refresh().then(…)` records `isCurrent('a')` and `isCurrent('b')`, then `setUser(next)` and `await tick()`: the recorded values are `false` and `next === 'b'`.
- [ ] **Step 2: Run** `node src/lib/listenerLoad.test.mjs`. Expected: FAIL (`isCurrent` is not a function).
- [ ] **Step 3: Implement** `isCurrent` in `listenerLoad.js`: `id !== null && id === userId`. Its comment says that it changes as soon as `setUser` is called, before any profile is applied.
- [ ] **Step 4: Run** `node src/lib/listenerLoad.test.mjs`. Expected: PASS, with every earlier test still passing.
- [ ] **Step 5: Prove the tests can fail.** On copies in the scratch directory, make each change alone and run the copied test. Expected: each one fails on an assertion.
  - `isCurrent` compares with the owner of the last applied profile instead of `userId`;
  - `isCurrent` drops the null check;
  - `isCurrent` always returns true.
- [ ] **Step 6: Pass it on** in `auth.jsx`: `isCurrentUser: listenerLoader.isCurrent` in `value`, with a comment that it follows sign-in at once, before the next render, and `isCurrentUser: () => false` in the default context.
- [ ] **Step 7: Commit** (`feat(auth): isCurrentUser follows sign-in before the next render (#165)`).

### Task 2: The three navigations

**Files:**
- existing: `src/lib/auth.jsx`
- modify: `src/pages/JournalPage.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`
- command: `node scripts/visual/compare.mjs build --here --out .visual/journal`
- command: `node scripts/visual/compare.mjs capture --dist .visual/journal/dist --out .visual/journal/shots --brand current`
- command: `node scripts/visual/compare.mjs diff .visual/base/shots-a .visual/journal/shots`

The three `compare.mjs` commands run in this order and need the base from Step 1 in the same worktree.

**Interfaces:**
- Consumes: `isCurrentUser` from `useAuth()` (Task 1).
- Produces: nothing for later tasks.

- [ ] **Step 1: Recapture the screenshot base** from `git merge-base HEAD origin/main`: `build --rev <that sha> --out .visual/base`; `capture --dist .visual/base/dist --out .visual/base/shots-a --brand current`, and again to `shots-b`; `diff` the two. Expected: 32 `ok`, exit 0. `.visual/` is not committed.
- [ ] **Step 2: Add the check** (spec §4.2, §4.3) in `Journal`: `const { pathname } = useLocation()`, and `canOpenJournalOf = useCallback(userId => isCurrentUser(userId) && window.location.pathname === pathname, [isCurrentUser, pathname])`. A comment says that both values change before the next render, which `cancelled` and `mountedRef` do not.
- [ ] **Step 3: Use it in the profile effect.** Inside the effect, `openOwnJournal(own)`: if `own?.handle`, and either `canOpenJournalOf(user.id)` or both `isCurrentUser(user.id)` and `window.location.pathname === '/journal/' + own.handle`, `navigate` to `/journal/${own.handle}` with `replace: true` and return; otherwise `setProfile(own)`, then `setLoading(false)`. A comment says that the browser can already be at that journal because this page's own navigation has not rendered yet. The `listener?.handle` branch calls `openOwnJournal(listener)` and returns. The branch after `getListenerByUser` keeps its `cancelled || !mountedRef.current` check, then calls `openOwnJournal(own)`. Add `canOpenJournalOf` and `isCurrentUser` to the dependencies. The branch for other handles does not change.
- [ ] **Step 4: Use it in `handleClaimSubmit`:** `if (mountedRef.current && canOpenJournalOf(uid))` before the `navigate`.
- [ ] **Step 5: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 6: Commit** (`fix(journal): navigate only for the current user and address (#165)`).
- [ ] **Step 7: Run the browser cases** of spec §7 with the script the controller supplies in the scratch directory. It has 9 cases, each with and without StrictMode. Expected on this head: 18 `ok`, exit 0. The controller runs it on `e835962` first; expected there: the five cases with a change of user or a click, twice each, end at the old user's journal, and `read: address changed and changed back` stays on "Loading journal…" without StrictMode.
- [ ] **Step 8: Compare the queries** with `e835962` (spec §7, second script), with the scripts the controller supplies in the scratch directory. Expected: no difference in any case, with and without StrictMode, and none in a production build when both profile reads answer in the same task. Without the second condition of Step 3, a claim whose refresh finds the row sends 17 queries instead of 12.
- [ ] **Step 9: Compare the current brand on the committed head:** the three `compare.mjs` commands above. Expected: 32 `ok`, exit 0. The PR records this, the browser and query results, that the scripts are not in the repo, and that the changes in `JournalPage.jsx` and `auth.jsx` have no automated test.
