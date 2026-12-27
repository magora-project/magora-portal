# Listener Read Race Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The `listener` profile in the auth context is only ever the signed-in user's own, from the newest read.

**Architecture:** A plain module, `src/lib/listenerLoad.js`, tracks the current user and the newest profile read, on top of `startOwnedLoad` from #155. `AuthProvider` keeps `{ owner, value }` in state, drives the loader from auth events, and derives `listener` in render. The handle prompt records the user it was opened for, and both navbars key `AccountMenu` by user.

**Tech Stack:** React 19, supabase-js, `node:test` (no React renderer), the screenshot harness `scripts/visual/compare.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-27-listener-read-race-design.md`. Executors read both.

## Global Constraints

- `src/lib/listenerLoad.js` imports only `./followState.js`: no React and no `src/lib/supabase.js`, which cannot load under `node:test`. The read is an argument.
- The auth context keeps its seven keys and their call signatures, and the queries sent while the user does not change stay the same (spec R-9). Every auth event with a user still reads the profile, even when the id has not changed (spec R-3).
- No new dependency; no control file changes, including `package.json` and `.github/lint-baseline.json`. If a lint count falls below the baseline, stop and report it.
- Never run `vite dev` or `vite preview`: they proxy `/api` to production. Use the harness.
- Out of scope: `src/lib/followState.js`, `src/lib/listener.js`, `src/pages/JournalPage.jsx` (#156), `src/components/ProfileEditorModal.jsx`, `src/components/HandlePrompt.jsx`.

## Review Focus

1. **A form awaits `refreshListener()` and an auth event starts a newer read:** the form does not stay on "Saving…". Pinned in Task 1 (`refresh resolves when it is cancelled`).
2. **A's save finishes after a switch to B:** its refresh reads B, and B's profile still arrives. Pinned in Task 1 (`refresh after a switch reads the new user`).
3. **Session refresh for the same user:** the profile does not blink to null while it is read again. Pinned in Task 1 (`the same user keeps the profile during a re-read`).
4. **A slow read from before a save finishes after the save's refresh:** the saved profile stays. Pinned in Task 1 (`the newest read for one user wins`).
5. **A handle owner acts before their profile has loaded:** no handle prompt appears. Pinned in Task 2 (`the prompt waits for this user's own profile`).

---

### Task 1: `listenerLoad.js`

**Files:**
- existing: `src/lib/followState.js`
- existing: `src/lib/followState.test.mjs`
- create: `src/lib/listenerLoad.js`
- create: `src/lib/listenerLoad.test.mjs`
- command: `node src/lib/listenerLoad.test.mjs`

**Interfaces:**
- Consumes: `startOwnedLoad(owner: string | null, load, apply) -> () => void` and `ownedValue(state, owner: string | null, fallback)` from `src/lib/followState.js`. The module uses the first; the tests also use the second.
- Produces: `createListenerLoader(read: (userId: string) => Promise<object | null>, apply: (state: { owner: string, value: object | null }) => void) -> { setUser(userId: string | null): void, refresh(): Promise<void> }`

- [ ] **Step 1: Write the failing tests** in `listenerLoad.test.mjs`. Copy the `deferred()`, `resolveAndSettle` and `rejectAndSettle` helpers from `followState.test.mjs`. The fake `read(userId)` records the id in `reads` and returns the next queued deferred's promise. `state` starts null and is assigned by `apply`, which also counts calls. `shown(id)` is `ownedValue(state, id, null)`. Profiles are `A = { id: 'a' }`, `A2 = { id: 'a', display_name: 'new' }`, `B = { id: 'b' }`. To check that a promise is pending or resolved, set a flag in its `then` and wait one `setImmediate`.
  - `setUser reads at once and applies the profile with its owner`: after `setUser('a')`, before any wait, `reads` deep-equals `['a']`; resolve `A`: `state` deep-equals `{ owner: 'a', value: A }`.
  - `sign-out while a read is pending drops the late result`: `setUser('a')`, `setUser(null)`, resolve `A`: apply count is 0, and `reads` deep-equals `['a']`.
  - `A to B with A finishing last keeps B`: `setUser('a')`, `setUser('b')`, resolve B's read with `B`, then A's with `A`: `state` deep-equals `{ owner: 'b', value: B }`.
  - `A to B with A finishing first shows nothing until B arrives`: `setUser('a')`, `setUser('b')`, resolve A's read: apply count is 0 and `shown('b') === null`; resolve B's: `shown('b') === B`.
  - `a direct switch hides the old profile at once`: `A` applied, then `setUser('b')`: `shown('b') === null`, and `shown(null) === null`.
  - `the same user keeps the profile during a re-read`: `A` applied, then `setUser('a')`: `reads` deep-equals `['a', 'a']` and `shown('a') === A` while pending; resolve `A2`: `shown('a') === A2`.
  - `the newest read for one user wins`: `setUser('a')`, then `refresh()`; resolve the second read with `A2`, then the first with `A`: `shown('a') === A2` and apply count is 1.
  - `refresh after a switch reads the new user`: take `const { refresh } = loader` while the user is `'a'`; `setUser('b')`; call `refresh()`: `reads` deep-equals `['a', 'b', 'b']`; resolve the last with `B`: `shown('b') === B`.
  - `refresh resolves after its profile is applied`: `A` applied, `const p = refresh()`: `p` is pending; resolve `A2`; in `p.then`, `shown('a') === A2`.
  - `refresh resolves when it is cancelled`: three cases, each with a pending `refresh()` promise that then resolves although its read never settles: a second `refresh()`, `setUser('b')`, `setUser(null)`.
  - `refresh with no user reads nothing`: on a new loader, and after `setUser('a')` then `setUser(null)`: `refresh()` resolves, `reads` has no new entry, apply count does not change.
  - `a failed read applies null and refresh resolves`: with `A` applied, for a `read` that rejects and one that throws synchronously: `await refresh()` resolves and `state` deep-equals `{ owner: 'a', value: null }`. For a read that rejects after `setUser(null)`: apply count does not change. The test process sees no `unhandledRejection` (register a listener that collects them, as `followState.test.mjs` does).
- [ ] **Step 2: Run** `node src/lib/listenerLoad.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `createListenerLoader` in `listenerLoad.js`, with the behaviour of spec §4.1. `setUser` and `refresh` share one internal start function. `refresh` takes no arguments and does not use `this`.
- [ ] **Step 4: Run** `node src/lib/listenerLoad.test.mjs`. Expected: PASS.
- [ ] **Step 5: Prove the tests can fail.** On copies of `listenerLoad.js`, `followState.js` and the test in the scratch directory, make each change alone and run the copied test. Expected: each one fails.
  - a new read does not cancel the pending one;
  - cancelling does not resolve the pending `refresh()`;
  - `refresh` reads the user who was current when the first read started;
  - `setUser` with an unchanged id reads nothing.
- [ ] **Step 6: Commit** (`feat(auth): a profile loader that keeps only the current user's newest read (#150)`).

### Task 2: `AuthProvider` and the navbars

**Files:**
- existing: `src/lib/followState.js`
- existing: `src/lib/listenerLoad.js`
- create: `src/lib/handlePrompt.js`
- create: `src/lib/handlePrompt.test.mjs`
- modify: `src/lib/auth.jsx`
- modify: `src/components/Navbar.jsx`
- modify: `src/components/v4/NavbarV4.jsx`
- command: `node src/lib/handlePrompt.test.mjs`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`
- command: `node scripts/visual/compare.mjs build --here --out .visual/listener`
- command: `node scripts/visual/compare.mjs capture --dist .visual/listener/dist --out .visual/listener/shots --brand current`
- command: `node scripts/visual/compare.mjs diff .visual/base/shots-a .visual/listener/shots`

The three `compare.mjs` commands run in this order and need the base from Step 1 in the same worktree.

**Interfaces:**
- Consumes: `createListenerLoader` (Task 1), `ownedValue` (`src/lib/followState.js`), `getListenerByUser(userId)` (`src/lib/listener.js`).
- Produces: no change to the shape of `useAuth()`.

- [ ] **Step 1: Recapture the screenshot base.** `git fetch origin`; `node scripts/visual/compare.mjs build --rev "$(git merge-base HEAD origin/main)" --out .visual/base`; `capture --dist .visual/base/dist --out .visual/base/shots-a --brand current`, and again to `shots-b`; `diff` the two. Expected: 32 `ok`, exit 0. `.visual/` is not committed.
- [ ] **Step 2: Implement** spec §4.2 in `auth.jsx`:
  - `const [listenerState, setListenerState] = useState(null)` replaces the `listener` state, and `const [listenerLoader] = useState(() => createListenerLoader(getListenerByUser, setListenerState))` replaces the `refreshListener` function;
  - the `getSession()` handler and the `onAuthStateChange` callback each call `listenerLoader.setUser(authUser?.id ?? null)` right after `setUser(authUser)`; when there is no user, the callback also calls `setListenerState(null)` and still closes the handle prompt; `setLoading(false)` stays where it is;
  - the effect's cleanup unsubscribes and calls `listenerLoader.setUser(null)`; its dependencies are `[listenerLoader]`;
  - in render, `const userId = user?.id ?? null` and `const listener = ownedValue(listenerState, userId, null)`;
  - in the context value, `refreshListener: listenerLoader.refresh`, and `promptHandleClaim` reads `userIdRef.current` when called and updates the holder with `requestPrompt(promptFor, userId, currentUserId)`;
  - `userIdRef = useRef(null)`, set to `userId` in a `useLayoutEffect` on `[userId]`;
  - `const [handlePromptFor, setHandlePromptFor] = useState(null)` replaces `handlePromptOpen`; sign-out sets it to null, and `onDismiss` updates it with `dismissPrompt(promptFor, userId)`;
  - `const showHandlePrompt = showsPrompt(handlePromptFor, userId, listenerState)`.
  - `src/lib/handlePrompt.js` imports nothing and exports three pure functions, tested first in `handlePrompt.test.mjs`:
    - `requestPrompt(promptFor, userId, currentUserId)` returns `userId` if it equals `currentUserId`, otherwise `promptFor`: `(null, 'a', 'a')` gives `'a'`, `('a', 'b', 'b')` gives `'b'`, `('b', 'a', 'b')` gives `'b'`;
    - `dismissPrompt(promptFor, userId)` returns null if the two are equal, otherwise `promptFor`: `('b', 'b')` gives null, `('b', 'a')` gives `'b'`;
    - `showsPrompt(promptFor, userId, listenerState)` is true only if `promptFor` and the state's `owner` both equal `userId` and the state's `value` has no handle. It is false for a null state, a state owned by another user, a value with a handle, another user, and a null user.
- [ ] **Step 3: Implement** spec §4.3: add `key={user.id}` to `<AccountMenu>` in `Navbar.jsx` and `NavbarV4.jsx`, each with a one-line comment that a new user closes the menu and the profile editor, whose form holds the old user's profile.
- [ ] **Step 4: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 5: Check** `git grep -nE "setListener\(|handlePromptOpen|setHandlePromptOpen" -- src`. Expected: no match. `git grep -n "<AccountMenu" -- src`. Expected: two matches, both with `key={user.id}`.
- [ ] **Step 6: Commit** (`fix(auth): the listener profile belongs to the signed-in user (#150)`).
- [ ] **Step 7: Compare the current brand on the committed head:** `build --here --out .visual/listener`, `capture --dist .visual/listener/dist --out .visual/listener/shots --brand current`, `diff .visual/base/shots-a .visual/listener/shots`. Expected: 32 `ok`, exit 0. Record it in the PR, with the statement that the `auth.jsx` and navbar wiring has no automated test (spec §5).
