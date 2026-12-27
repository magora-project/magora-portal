# Follow State Race Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Follow state loaded for one viewer (and, on a journal, one profile) is never shown to, or overwritten for, another.

**Architecture:** A plain module, `src/lib/followState.js`, holds the cancellable load, the ownership check and the three follow reads. `useTodayFeed` and `JournalPage` keep `{ owner, value }` in state, start loads through it, and derive what they show from it in render.

**Tech Stack:** React 19, supabase-js, `node:test` (no React renderer), the screenshot harness `scripts/visual/compare.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-26-follow-list-race-design.md`. Executors read both.

## Global Constraints

- `src/lib/followState.js` imports nothing: no React and no `src/lib/supabase.js`, which cannot load under `node:test`. The client is an argument.
- `useTodayFeed`'s return value, and the queries sent for a viewer who does not change, stay the same (spec R-5).
- Follow effects keep the whole `user` object in their dependencies, not `user.id`, so a session refresh reads the lists again (spec R-3).
- No new dependency; no control file changes, including `package.json` and `.github/lint-baseline.json`. If a lint count falls below the baseline, stop and report it.
- Never run `vite dev` or `vite preview`: they proxy `/api` to production. Use the harness.
- Out of scope: `src/lib/auth.jsx` (#150), `src/pages/NodePage.jsx`, `src/lib/journalFollows.js`, follower counts.

## Review Focus

1. **Direct switch from A to B before B's read finishes:** B sees no follows, not A's. Pinned in Task 1 (`a switch hides the old owner's value at once`).
2. **Session refresh for the same viewer:** the lists do not blink to empty while they are read again. Pinned in Task 1 (`the same owner keeps its value during a reload`).
3. **The `listener_follows` read finishes after a switch:** no `listeners` query goes out for the old viewer's ids. Pinned in Task 1.
4. **`false` is a loaded value, not a missing one:** `ownedValue` returns a stored `false` even if the fallback is `true`. Pinned in Task 1.

---

### Task 1: `followState.js`

**Files:**
- existing: `src/lib/useTodayFeed.js`
- existing: `src/pages/JournalPage.jsx`
- create: `src/lib/followState.js`
- create: `src/lib/followState.test.mjs`
- command: `node src/lib/followState.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `startOwnedLoad(owner: string | null, load: (isCurrent: () => boolean) => Promise<T>, apply: (state: { owner: string, value: T | null }) => void) -> () => void` (the cancel function)
  - `ownedValue(state: { owner, value } | null, owner: string | null, fallback: T) -> T`
  - `loadFollowedNodeIds(client) -> Promise<string[]>`
  - `loadFollowedHandles(client, isCurrent: () => boolean) -> Promise<string[]>`
  - `loadIsFollowing(client, profileId: string, userId: string) -> Promise<boolean>`

- [ ] **Step 1: Write the failing tests** in `followState.test.mjs`. Use a `deferred()` helper (`{ promise, resolve, reject }`), and a fake client whose `from(table)` returns a thenable builder that records `[table, method, ...args]` for `select`, `eq`, `in` and `maybeSingle`, and resolves to the result queued for that table. "Settle" means resolve or reject, then wait one `setImmediate`. `state` is a variable that `apply` assigns.
  - `a finished load is applied with its owner`: owner `'a'`, resolve `['n1']`: `state` deep-equals `{ owner: 'a', value: ['n1'] }`.
  - `a null owner loads nothing`: `load` and `apply` are never called; the returned cancel does not throw.
  - `sign-out while a load is pending drops the late result`: start `'a'`, cancel, resolve: `apply` call count is 0.
  - `A to B with A finishing last keeps B`: start `'a'`, cancel it, start `'b'`, resolve b `['nb']`, then a `['na']`: `state` deep-equals `{ owner: 'b', value: ['nb'] }`.
  - `a switch hides the old owner's value at once`: with `state = { owner: 'a', value: ['na'] }`, `ownedValue(state, 'b', NONE) === NONE` and `ownedValue(state, null, NONE) === NONE`.
  - `the same owner keeps its value during a reload`: `state = { owner: 'a', value: ['old'] }`, start `'a'` again: `ownedValue(state, 'a', NONE)` deep-equals `['old']` while pending and `['new']` after it resolves.
  - `ownedValue returns a loaded false and falls back on null`: `ownedValue({ owner: 'a', value: false }, 'a', true) === false`; `ownedValue({ owner: 'a', value: null }, 'a', NONE) === NONE`; `ownedValue(null, 'a', NONE) === NONE`.
  - `a failed load applies null, and nothing after cancel`: for a `load` that rejects and one that throws synchronously: `state` deep-equals `{ owner: 'a', value: null }`. For a load that rejects after cancel: `apply` call count is 0. The test process sees no `unhandledRejection`.
  - `loadFollowedNodeIds`: result `[{ node_id: 'n1' }, { node_id: 'n2' }]` gives `['n1', 'n2']`; calls are exactly `['journal_follows', 'select', 'node_id']`. `{ data: [] }` and `{ data: null, error: {} }` give `[]`.
  - `loadFollowedHandles`: follows `[{ followed_id: 'u1' }, { followed_id: 'u2' }]` and listeners `[{ handle: 'ana' }, { handle: null }]` give `['ana']`; calls are exactly `['listener_follows', 'select', 'followed_id']`, `['listeners', 'select', 'handle']`, `['listeners', 'in', 'id', ['u1', 'u2']]`. An error on either query gives `[]`.
  - `loadFollowedHandles sends no second query without ids or after cancel`: with empty follows, and with two ids but `isCurrent` returning false once the first query has resolved: result `[]`, and no call names `listeners`.
  - `loadIsFollowing`: `{ data: { followed_id: 'p' } }` gives `true`; `{ data: null }` and `{ data: null, error: {} }` give `false`; calls are exactly `['listener_follows', 'select', 'followed_id']`, `['listener_follows', 'eq', 'followed_id', 'p']`, `['listener_follows', 'eq', 'user_id', 'u']`, `['listener_follows', 'maybeSingle']`.
- [ ] **Step 2: Run** `node src/lib/followState.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the five functions in `followState.js`, with the behaviour of spec §4.1. Take the queries from `useTodayFeed.js` (the two follow effects) and `JournalPage.jsx` (the "Is the signed-in viewer following this journal?" effect).
- [ ] **Step 4: Run** `node src/lib/followState.test.mjs`. Expected: PASS.
- [ ] **Step 5: Prove the tests can fail.** On a copy of the module in the scratch directory, with a copy of the test beside it, make each change alone and run the copied test. Expected: each one fails.
  - the cancel function does nothing;
  - `ownedValue` ignores `owner`;
  - `loadFollowedHandles` ignores `isCurrent`.
- [ ] **Step 6: Commit** (`feat(follows): owned, cancellable follow loads (#144)`).

### Task 2: `useTodayFeed`

**Files:**
- existing: `src/lib/followState.js`
- modify: `src/lib/useTodayFeed.js`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: `startOwnedLoad`, `ownedValue`, `loadFollowedNodeIds`, `loadFollowedHandles` (Task 1).
- Produces: no change to `useTodayFeed({ withAci })` or what it returns.

- [ ] **Step 1: Implement** spec §4.2:
  - states `followedNodes` and `followedPeople`, both starting as `null`;
  - `const viewer = user?.id ?? null`; effects on `[user]` that return `startOwnedLoad(user?.id ?? null, () => loadFollowedNodeIds(supabase), setFollowedNodes)` and `startOwnedLoad(user?.id ?? null, isCurrent => loadFollowedHandles(supabase, isCurrent), setFollowedPeople)`;
  - `followedIds = ownedValue(followedNodes, viewer, NONE)` and `followedHandles = ownedValue(followedPeople, viewer, NONE)`, with a module-level `const NONE = []`;
  - keep the comments that say why each list is read; remove the `set-state-in-effect` disable on the first effect.
- [ ] **Step 2: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 3: Check** `git grep -nE "setFollowedIds|setFollowedHandles" -- src`. Expected: no match.
- [ ] **Step 4: Commit** (`fix(feed): follow lists belong to the viewer they were read for (#144)`).

### Task 3: `JournalPage`

**Files:**
- existing: `src/lib/followState.js`
- modify: `src/pages/JournalPage.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`
- command: `node scripts/visual/compare.mjs build --here --out .visual/follow`
- command: `node scripts/visual/compare.mjs capture --dist .visual/follow/dist --out .visual/follow/shots --brand current`
- command: `node scripts/visual/compare.mjs diff .visual/base/shots-a .visual/follow/shots`

The three `compare.mjs` commands run in this order and need the base from Step 1 in the same worktree.

**Interfaces:**
- Consumes: `startOwnedLoad`, `ownedValue`, `loadIsFollowing` (Task 1).
- Produces: nothing for later tasks.

- [ ] **Step 1: Recapture the screenshot base.** `git fetch origin`; `node scripts/visual/compare.mjs build --rev "$(git merge-base HEAD origin/main)" --out .visual/base`; `capture --dist .visual/base/dist --out .visual/base/shots-a --brand current`, and again to `shots-b`; `diff` the two. Expected: 32 `ok`, exit 0. `.visual/` is not committed.
- [ ] **Step 2: Implement** spec §4.3:
  - `const [follow, setFollow] = useState(null)` replaces the `following` state;
  - in render, `followOwner` is `user.id + ':' + profile.id` when both ids exist, otherwise null, and `const following = ownedValue(follow, followOwner, false)`;
  - `followOwnerRef = useRef(null)`, set to `followOwner` in a `useLayoutEffect` on `[followOwner]`;
  - the effect on `[profile, user]` builds the same owner string and returns `startOwnedLoad(owner, () => loadIsFollowing(supabase, profile.id, user.id), setFollow)`;
  - `toggleFollow` captures `followOwner` before its first await. Where it called `setFollowing(next)`, it now calls `setFollow({ owner, value: next })` only if `followOwnerRef.current === owner`. The two writes, the follower count updates and `followBusy` do not change.
- [ ] **Step 3: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 4: Check** `git grep -n "setFollowing\b" -- src/pages/JournalPage.jsx`. Expected: no match.
- [ ] **Step 5: Commit** (`fix(journal): Follow state belongs to one viewer and journal (#144)`).
- [ ] **Step 6: Compare the current brand on the committed head:** `build --here --out .visual/follow`, `capture --dist .visual/follow/dist --out .visual/follow/shots --brand current`, `diff .visual/base/shots-a .visual/follow/shots`. Expected: 32 `ok`, exit 0. Record it in the PR, with the statement that the hook and page wiring has no automated test (spec §5).
