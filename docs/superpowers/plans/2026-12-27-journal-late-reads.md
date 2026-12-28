# Journal Late Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A journal page shows only the journal in its address, and a late follow read never undoes a Follow or Unfollow click.

**Architecture:** `createFollowReads` in `src/lib/followState.js` tracks the pending follow read, so a successful click can drop it. `JournalPage` becomes a wrapper that gives the page component a React key for each journal (or each user, on `/journal/me`), and the page's four reads cancel on cleanup.

**Tech Stack:** React 19, react-router-dom 7, supabase-js, `node:test` (no React renderer), the screenshot harness `scripts/visual/compare.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-27-journal-late-reads-design.md`. Executors read both.

## Global Constraints

- `src/lib/followState.js` keeps having no imports. Its existing exports do not change.
- The queries sent for a visitor who stays on one journal are the same as today (spec R-7).
- No new dependency; no control file changes, including `package.json` and `.github/lint-baseline.json`. If a lint count falls below the baseline, stop and report it: the controller lowers it in this PR (spec §7). A count must not rise.
- Never run `vite dev` or `vite preview`: they proxy `/api` to production. Use the harness.
- Out of scope: `src/lib/auth.jsx`, `src/lib/listener.js`, `src/lib/useTodayFeed.js`, `src/pages/NodePage.jsx`, and everything in spec §6.

## Review Focus

1. **A follow read rejects after the click's write succeeded:** the button keeps the clicked value. Pinned in Task 1 (`a late rejection after settle changes nothing`).
2. **The session refreshes just after a click:** the new follow read still applies. Pinned in Task 1 (`a read started after settle applies`).
3. **An old effect's cleanup runs after a newer read started:** the newer read survives. Pinned in Task 1 (`a second read drops the first, whose cancel leaves the second alone`).
4. **A profile read is cancelled and nothing replaces it:** the page must not stay on "Loading journal…". No automated test (no React renderer); the Task 2 reviewer checks it against spec §4.2.

---

### Task 1: `createFollowReads`

**Files:**
- modify: `src/lib/followState.js`
- modify: `src/lib/followState.test.mjs`
- command: `node src/lib/followState.test.mjs`

**Interfaces:**
- Consumes: `startOwnedLoad(owner: string | null, load, apply) -> () => void`, in the same file.
- Produces: `createFollowReads(apply: (state: { owner: string, value: boolean | null }) => void) -> { read(owner: string | null, load: () => Promise<boolean>): () => void, settle(owner: string, value: boolean): void }`

- [ ] **Step 1: Write the failing tests** in `followState.test.mjs`, with its `deferred`, `resolveAndSettle`, `rejectAndSettle` and `recorder` helpers. `r` is a `recorder()` and `reads` is `createFollowReads(r.apply)`.
  - `a read that finishes after settle changes nothing`: for each `clicked` of `true` and `false`, on a new recorder: `read('v:p', () => d.promise)`, `settle('v:p', clicked)`, then resolve `d` with `!clicked`: `r.state` deep-equals `{ owner: 'v:p', value: clicked }` and `r.applies === 1`.
  - `a late rejection after settle changes nothing`: the same with `clicked` true and `d` rejected: `r.state` deep-equals `{ owner: 'v:p', value: true }` and `r.applies === 1`.
  - `a read started after settle applies`: `settle('v:p', true)`, then `read('v:p', …)` resolved with `false`: `r.state` deep-equals `{ owner: 'v:p', value: false }`.
  - `a pending read applies when nothing settles`: `read('v:p', …)` resolved with `true`: `r.state` deep-equals `{ owner: 'v:p', value: true }`.
  - `a second read drops the first, whose cancel leaves the second alone`: `const cancelFirst = read('v:p', first)`, `read('v:q', second)`, `cancelFirst()`; resolve `first` with `true`: `r.applies === 0`; resolve `second` with `true`: `r.state` deep-equals `{ owner: 'v:q', value: true }`.
  - `the cancel that read returns drops that read`: `read('v:p', …)()`, then resolve with `true`: `r.applies === 0`.
  - `a null owner reads nothing and drops the pending read`: `read('v:p', () => d.promise)`, then `read(null, load)`: `load` was never called; resolve `d` with `true`: `r.applies === 0`.
- [ ] **Step 2: Run** `node src/lib/followState.test.mjs`. Expected: FAIL (`createFollowReads` is not exported).
- [ ] **Step 3: Implement** `createFollowReads` in `followState.js`, with the behaviour of spec §4.4 and a comment saying why `settle` drops the pending read: the database may have answered it before the write.
- [ ] **Step 4: Run** `node src/lib/followState.test.mjs`. Expected: PASS, with every earlier test still passing.
- [ ] **Step 5: Prove the tests can fail.** On copies of the module and its test in the scratch directory, make each change alone and run the copied test. Expected: each one fails on an assertion.
  - `settle` does not cancel the pending read;
  - `read` does not cancel the pending read;
  - the function `read` returns cancels whichever read is pending, not only its own.
- [ ] **Step 6: Commit** (`feat(follows): a settled click drops the pending follow read (#151)`).

### Task 2: `JournalPage`

**Files:**
- existing: `src/lib/followState.js`
- existing: `src/App.jsx`
- modify: `src/pages/JournalPage.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`
- command: `node scripts/visual/compare.mjs build --here --out .visual/journal`
- command: `node scripts/visual/compare.mjs capture --dist .visual/journal/dist --out .visual/journal/shots --brand current`
- command: `node scripts/visual/compare.mjs diff .visual/base/shots-a .visual/journal/shots`

The three `compare.mjs` commands run in this order and need the base from Step 1 in the same worktree.

**Interfaces:**
- Consumes: `createFollowReads` (Task 1); `loadIsFollowing(client, profileId, userId)` and `ownedValue` (`src/lib/followState.js`).
- Produces: the default export `JournalPage`, still with no props.

- [ ] **Step 1: Recapture the screenshot base.** `git fetch origin`; `node scripts/visual/compare.mjs build --rev "$(git merge-base HEAD origin/main)" --out .visual/base`; `capture --dist .visual/base/dist --out .visual/base/shots-a --brand current`, and again to `shots-b`; `diff` the two. Expected: 32 `ok`, exit 0. `.visual/` is not committed.
- [ ] **Step 2: One instance per journal** (spec §4.1). Rename the component to `Journal` and remove its `export default`. Add the default export `JournalPage`, which takes `handle` from `useParams()`, lowercased as today, and `user` from `useAuth()`, and returns `<Journal key={…} handle={handle} />`. The key is `` `me:${user?.id ?? ''}` `` when the handle is `me`, otherwise `` `handle:${handle}` ``. `Journal` takes `handle` as a prop and no longer calls `useParams`. A comment on the wrapper says that a new key clears the old journal's state.
- [ ] **Step 3: Cancel late reads** (spec §4.2). Each of the four effects gets `let cancelled = false` and returns `() => { cancelled = true }` on every path that starts a read:
  - profile: checked after each of the two awaits, and first in the `catch`, before `console.warn`;
  - Listens: checked after the `Promise.all`, before the error check;
  - listening posts: checked after the await, before the error check;
  - follower count: checked in the `then`, before `setFollowerCount`.
  - The state each effect sets when it is not cancelled, and the order it sets it in, do not change.
- [ ] **Step 4: Guard navigation** (spec §4.3). Add `mountedRef = useRef(false)`, set to true in a `useLayoutEffect` with `[]` and to false in its cleanup, with a comment that this cleanup runs inside the commit and an ordinary effect's may run after it. The `navigate` that follows `getListenerByUser` is reached only if `!cancelled && mountedRef.current`. In `handleClaimSubmit`, `navigate` after `refreshListener()` runs only if `mountedRef.current`. The `navigate` for `listener?.handle` runs synchronously in the effect and does not change.
- [ ] **Step 5: Follow reads** (spec §4.4). `const [followReads] = useState(() => createFollowReads(setFollow))`. The follow effect returns `followReads.read(followOwnerOf(user, profile), () => loadIsFollowing(supabase, profile.id, user.id))`, with `followReads` added to its dependencies. In `toggleFollow`, `setFollowingIfCurrent` keeps its owner check and calls `followReads.settle(owner, value)` in place of `setFollow`. Remove the `startOwnedLoad` import.
- [ ] **Step 6: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 7: Check** `git grep -n "startOwnedLoad\|setFollow(" -- src/pages/JournalPage.jsx`. Expected: no match. `git grep -c "cancelled = true" -- src/pages/JournalPage.jsx`. Expected: 4.
- [ ] **Step 8: Commit** (`fix(journal): the page shows only the journal in its address (#156, #151)`).
- [ ] **Step 9: Compare the current brand on the committed head:** `build --here --out .visual/journal`, `capture --dist .visual/journal/dist --out .visual/journal/shots --brand current`, `diff .visual/base/shots-a .visual/journal/shots`. Expected: 32 `ok`, exit 0. Record it in the PR, with the statement that the changes in `JournalPage.jsx` have no automated test (spec §7).
