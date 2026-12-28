# Profile Avatar Patch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Saving a profile changes the avatar only when a new picture was uploaded.

**Architecture:** A pure function in `src/lib/profilePatch.js` builds the update from the form fields and an optional uploaded path. `ProfileEditorModal` calls it and stops reading `listener` when it saves.

**Tech Stack:** React 19, supabase-js, `node:test` (no React renderer).

**Spec:** `docs/superpowers/specs/2026-12-27-profile-avatar-patch-design.md`. Executors read both.

## Global Constraints

- `src/lib/profilePatch.js` has no imports.
- No new dependency; no control file changes, including `package.json` and `.github/lint-baseline.json`. If a lint count falls below the baseline, stop and report it.
- Never run `vite dev` or `vite preview`: they proxy `/api` to production.
- Out of scope: `src/lib/listener.js`, `src/lib/auth.jsx`, `src/components/Navbar.jsx`, `src/pages/JournalPage.jsx`.

## Review Focus

1. **The upload succeeds but its response has no path** (`uploadViaFunction` returns `data.path` unchecked): the stored avatar path is left alone. Pinned in Task 1 (`no uploaded path leaves the avatar out`).
2. **The user clears their bio:** it is saved as null, not left out of the update. Pinned in Task 1 (`empty text fields are sent as null`).

---

### Task 1: `profilePatch` and the profile editor

**Files:**
- existing: `src/lib/listener.js`
- create: `src/lib/profilePatch.js`
- create: `src/lib/profilePatch.test.mjs`
- modify: `src/components/ProfileEditorModal.jsx`
- command: `node src/lib/profilePatch.test.mjs`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: `uploadListenerAvatar(userId: string, file: File) -> Promise<string>` and `updateListener(userId: string, patch: object) -> Promise<object>` from `src/lib/listener.js`.
- Produces: `profilePatch({ displayName, bio, homeRegion }: { displayName: string, bio: string, homeRegion: string }, uploadedAvatarPath?: string | null) -> { display_name: string | null, bio: string | null, home_region: string | null, avatar_path?: string }`

- [ ] **Step 1: Write the failing tests** in `profilePatch.test.mjs`, in the style of `src/lib/handlePrompt.test.mjs`. `fields` is `{ displayName: 'Ana', bio: 'Owls', homeRegion: 'Rockies' }`.
  - `no uploaded path leaves the avatar out`: for each of `null`, `undefined` and `''` as the path, `Object.keys(profilePatch(fields, path)).sort()` deep-equals `['bio', 'display_name', 'home_region']`. Check the keys, not the value: `avatar_path: undefined` must fail.
  - `an uploaded path is sent`: `profilePatch(fields, 'u1/avatar.png')` deep-equals `{ display_name: 'Ana', bio: 'Owls', home_region: 'Rockies', avatar_path: 'u1/avatar.png' }`.
  - `empty text fields are sent as null`: `profilePatch({ displayName: '', bio: '', homeRegion: '' }, null)` deep-equals `{ display_name: null, bio: null, home_region: null }`.
- [ ] **Step 2: Run** `node src/lib/profilePatch.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `profilePatch` in `profilePatch.js`, with the behaviour of spec §4 and a comment saying why the avatar is left out: the update changes only the columns it is given.
- [ ] **Step 4: Run** `node src/lib/profilePatch.test.mjs`. Expected: PASS.
- [ ] **Step 5: Prove the tests can fail.** On copies of the module and its test in the scratch directory, make each change alone and run the copied test. Expected: each one fails.
  - `avatar_path` is always present, as `uploadedAvatarPath ?? null`;
  - `avatar_path` is never added;
  - empty text fields are passed through as `''`.
- [ ] **Step 6: Use it** in `handleSubmit` of `ProfileEditorModal.jsx`: `const uploadedAvatarPath = avatar ? await uploadListenerAvatar(uid, avatar) : null`, then `await updateListener(uid, profilePatch({ displayName, bio, homeRegion }, uploadedAvatarPath))`. Nothing else in the file changes, apart from the import.
- [ ] **Step 7: Check** `git grep -n "avatar_path" -- src/components/ProfileEditorModal.jsx`. Expected: no match.
- [ ] **Step 8: Run** `npm test`, `npm run lint:ratchet` and `npm run build`. Expected: all exit 0.
- [ ] **Step 9: Commit** (`fix(profile): a save leaves the avatar alone unless a new one was uploaded (#160)`). The PR states that the call in `ProfileEditorModal.jsx` has no automated test (spec §5).
