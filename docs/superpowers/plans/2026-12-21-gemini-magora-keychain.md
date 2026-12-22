# Local Gemini reviewer reads the gemini-magora keychain item Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a Mac, `gemini_review.py` and the Node Gemini adapter take the key only from the `gemini-magora` keychain item; elsewhere they read `GEMINI_API_KEY`, so CI is unchanged.

**Architecture:** One resolution rule (spec §3), written once per language: Python `load_key()` copied from method-project B1 (`01553efe69`), Node `loadKey()` beside the adapter's `run()`. A seam variable, `GEMINI_BILLING_SECURITY_BIN`, keeps every test off the real keychain.

**Tech Stack:** Python 3 stdlib (`subprocess`, `unittest`), Node ESM (`node:child_process` `spawnSync`, `node:fs` `lstatSync`), `/usr/bin/security`.

**Spec:** `docs/superpowers/specs/2026-12-21-gemini-magora-keychain-design.md`

## Global Constraints

- Keychain service: `gemini-magora`. Lookup argv after the binary: `find-generic-password -w -s gemini-magora` (service only).
- Binary: `GEMINI_BILLING_SECURITY_BIN` if set and non-empty, else `/usr/bin/security`. Its existence (`os.lstat` / `lstatSync` succeeds) picks the keychain branch; only an `ENOENT` or `ENOTDIR` failure (`FileNotFoundError` / `NotADirectoryError`) picks the environment branch, and any other `lstat` failure refuses (spec §3 item 3, amendment 2026-12-22). Node also reads the seam from `process.env` when the passed `env` lacks it.
- Keychain branch: stdin closed, output captured, timeout 10 s; no fallback to `GEMINI_API_KEY` on any failure.
- `_check`: refuse any whitespace character, or any character outside latin-1; the message carries the length, never the value.
- Refusal: Python `main()` prints the reason to stderr and returns 2, nothing sent; Node `run()` returns `{ exitCode: 2, stderr }` before the size check and any request.
- No output anywhere carries the key or anything `security` printed.
- Test seam value: `/nonexistent/gemini-billing-test/security`.
- `.github/workflows/gemini-review.yml` is not edited.

## Review Focus

- `GEMINI_BILLING_SECURITY_BIN=""` (set but empty) must behave as unset, i.e. use `/usr/bin/security`, never treat `""` as a path. Pinned in Task 1 and Task 2.
- A locked keychain can make `security` wait on a GUI prompt: the 10 s timeout must end it and refuse, not hang the review. Pinned by the timeout tests in Tasks 1 and 2.
- `security` prints the value with a trailing newline: it must be stripped, not refused as whitespace. Pinned by the happy-path tests (the fakes print `value\n`).
- A key that is correct in the keychain but a different key is exported in the terminal: the keychain must win. Pinned by the keychain-wins tests.

---

### Task 1: Python `load_key()` and its tests

**Files:**
- existing: `~/method-project/scripts/review/gemini_review.py` (reference only: B1, commit `01553efe69`)
- modify: `scripts/review/gemini_review.py`
- create: `scripts/review/test_gemini_review.py`
- create: `scripts/review/gemini_review_py.test.mjs`
- command: `npm test`

**Interfaces:**
- Produces: in `gemini_review.py`, `SECURITY_BIN = "/usr/bin/security"`, `SECURITY_TIMEOUT = 10`, `KEYCHAIN_SERVICE = "gemini-magora"`, `SECURITY_SEAM_VAR = "GEMINI_BILLING_SECURITY_BIN"`, `class KeyUnavailable(RuntimeError)`, `_check(value: str) -> str`, `load_key() -> str`. Task 2's parity test greps the first and fourth literals.

- [ ] **Step 1: Write the failing tests** in `scripts/review/test_gemini_review.py`:
  - `setUpModule`: save `os.environ.get(SEAM)`, set it to `/nonexistent/gemini-billing-test/security`; start a `unittest.mock.patch` of `gemini_review.subprocess.run` with a wrapper that raises `AssertionError("real keychain")` when `argv[0] == "/usr/bin/security"` or `argv[0]` is not an absolute path (amendment 2026-12-22), and otherwise calls the original. `tearDownModule` stops it and restores the seam.
  - `_fake_security(test, value: bytes | None = None, script: str | None = None, mode=0o700) -> str`: as B1's helper, but serving `-s gemini-magora`; it prints `value` plus `\n`, exits 44 on any other argv, records argv to `<dir>/argv`, patches the seam for that test only.
  - `class TestIsolation`: `test_the_seam_points_at_a_missing_path` asserts `os.environ[SEAM] == "/nonexistent/gemini-billing-test/security"` and `not os.path.lexists(...)`.
  - `class TestKeyResolution`, one test each, asserting the exact behaviour:
    - `test_keychain_value_is_returned_and_argv_is_exact`: `load_key() == "k-abc"`; argv file == `find-generic-password -w -s gemini-magora`.
    - `test_keychain_wins_over_the_environment`: with `GEMINI_API_KEY=env-key`, returns the keychain value.
    - `test_missing_item_refuses_with_no_env_fallback`: fake exits 44, `GEMINI_API_KEY` set; raises `KeyUnavailable`; message contains `gemini-magora`.
    - `test_empty_value_refuses`
    - `test_timeout_refuses`: fake sleeps 5, `SECURITY_TIMEOUT` patched to 1.
    - `test_non_utf8_refuses`: fake prints `b"\xff\xfe"`.
    - `test_internal_whitespace_refuses_in_both_branches` and `test_non_latin1_refuses_in_both_branches`: message contains `length=` and not the value.
    - `test_environment_branch_uses_GEMINI_API_KEY` and `test_environment_branch_unset_refuses`.
    - `test_empty_seam_means_the_real_path`: seam `""`, `gemini_review.os.lstat` patched to record its argument and raise `FileNotFoundError`; asserts the recorded path is `/usr/bin/security` (amendment 2026-12-22: was `os.path.lexists`).
    - `test_lstat_error_other_than_absence_refuses` (amendment 2026-12-22): `gemini_review.os.lstat` patched to raise `PermissionError`, `GEMINI_API_KEY=env-key`; raises `KeyUnavailable`, message names `PermissionError` and not `env-key`; the `subprocess.run` guard sees no call.
    - `test_not_a_directory_is_absence` (amendment 2026-12-22): `os.lstat` patched to raise `NotADirectoryError`, `GEMINI_API_KEY=env-key`; returns `env-key`.
    - `test_the_guard_refuses_a_relative_executable` (amendment 2026-12-22, `TestIsolation`): `subprocess.run(["security", "-h"])` through the module's patched `gr.subprocess.run` raises `AssertionError`.
    - `test_unlaunchable_seam_refuses`: fake with `mode=0o600`.
    - `test_nothing_is_printed`: for success and each refusal above, with `contextlib.redirect_stdout/stderr` around `load_key()`, both buffers are empty; the fake also writes `SECRET-STDERR` to its stderr, and no exception message contains it or the value.
  - `class TestMain`: `test_main_returns_2_and_sends_nothing`: fake exits 44, `gemini_review.run_once` patched to fail the test if called, stdin patched to a one-line diff; `main(["t"]) == 2`; stderr names `gemini-magora` and does not contain the env key.
- [ ] **Step 2: Write the shim** `scripts/review/gemini_review_py.test.mjs`: on `process.platform === 'win32'` it prints `SKIPPED on win32: the Python key tests use sh fakes; they run on ubuntu CI and on a Mac` and exits 0 (CI's `test` job runs `npm test` on ubuntu-latest and windows-latest; the keychain branch is macOS-only). Elsewhere: `spawnSync('python3', ['-I', '-m', 'unittest', 'discover', '-s', 'scripts/review', '-t', 'scripts/review', '-p', 'test_gemini_review.py', '-v'], { cwd: <repo root from import.meta.url>, stdio: 'inherit' })`; `process.exit(1)` when `r.error` or `r.status !== 0`. Check that `-I` still imports `gemini_review` (discover puts `-s` on `sys.path`).
- [ ] **Step 3: Run it** (`npm test`). Expected: FAIL in the shim: `ImportError` for `KeyUnavailable` / `load_key`.
- [ ] **Step 4: Implement** in `scripts/review/gemini_review.py`: the Interfaces names, copied from B1 with "Method Project" → "Magora Project" and the service `gemini-magora`. `load_key()` treats an empty seam as unset (`os.environ.get(SECURITY_SEAM_VAR) or SECURITY_BIN`). In `main()`, replace the `os.environ.get("GEMINI_API_KEY")` block with `try: key = load_key()` / `except KeyUnavailable as exc: print(exc, file=sys.stderr); return 2`, at the same place (before stdin is read). Docstring line 13 names the keychain item on a Mac, else `GEMINI_API_KEY`. Keep B1's `nosemgrep` comment on the `subprocess.run`.
- [ ] **Step 5: Run it** (`npm test`). Expected: PASS, the shim lists every test above as `ok`.
- [ ] **Step 6: Commit** (`feat(review): gemini_review.py reads the gemini-magora keychain item on a Mac`).

### Task 2: Node `loadKey()` in the Gemini adapter, and the runner tests' seam

**Files:**
- modify: `scripts/review/adapters/gemini.mjs`
- modify: `scripts/review/adapters/adapters.test.mjs`
- modify: `scripts/review/runner.test.mjs`
- command: `npm test`
- command: `npm run lint:ratchet`

**Interfaces:**
- Consumes: Task 1's `KEYCHAIN_SERVICE` and `SECURITY_SEAM_VAR` literals in `gemini_review.py` (parity test).
- Produces: from `gemini.mjs`, `KEYCHAIN_SERVICE = 'gemini-magora'`, `SECURITY_SEAM_VAR = 'GEMINI_BILLING_SECURITY_BIN'`, `SECURITY_BIN = '/usr/bin/security'`, `SECURITY_TIMEOUT_MS = 10_000`, `loadKey({ env = process.env, spawnSyncImpl = spawnSync, lstatImpl = lstatSync } = {}) -> { key: string } | { error: string }`. `run()` gains optional `spawnSyncImpl` and `lstatImpl`, passed through to `loadKey` (test injection, like `fetchImpl`).

- [ ] **Step 1: Write the failing tests.**
  - `adapters.test.mjs`, at the top before the imports run any Gemini call: `process.env.GEMINI_BILLING_SECURITY_BIN = '/nonexistent/gemini-billing-test/security'`, then `if (process.env.GEMINI_BILLING_SECURITY_BIN !== '/nonexistent/gemini-billing-test/security') { console.error('seam not set'); process.exit(1) }` guarding the first Gemini call; plus `ok('gemini tests: the seam points at a missing path', ...)`.
  - `runner.test.mjs`: the same assignment and guard before its first Gemini call.
  - `loadKey` cases in `adapters.test.mjs`, with `fakeSpawn({ status = 0, stdout = Buffer.from('k-abc\n'), stderr = Buffer.from('SECRET-STDERR'), error, signal = null })` recording `(cmd, argv, opts)` and `lstatImpl` that returns for the seam path or throws `ENOENT`:
    - keychain value returned; `cmd === seam`; `argv` deep-equals `['find-generic-password', '-w', '-s', 'gemini-magora']`; `opts.stdio[0] === 'ignore'`; `opts.timeout === 10_000`.
    - keychain wins over `env.GEMINI_API_KEY`.
    - refuses, never returning the env key, on: `status: 44`; `error: { code: 'ETIMEDOUT' }`; `error: { code: 'EACCES' }`; `signal: 'SIGKILL'`; `stdout: Buffer.from([0xff, 0xfe])`; `stdout: Buffer.from('\n')`; `'a b'`; `'kéy€'` (latin-1 fail; message has `length=`).
    - env branch (lstat throws `ENOENT`): returns `env.GEMINI_API_KEY` trimmed; unset refuses; `'a\nb'` refuses. `ENOTDIR` also takes the env branch (amendment 2026-12-22).
    - lstat throws `EACCES`, or an error with no code: refuses, names the code (or `error`), never returns the env key, and `fakeSpawn` is never called (amendment 2026-12-22).
    - seam precedence: `env` seam over `process.env` seam; `process.env` seam when `env` lacks it; `env` seam `''` falls through to `process.env`; with both empty, `lstatImpl` is called with `/usr/bin/security`.
    - no reason string contains `k-abc`, `SECRET-STDERR`, or the env key.
  - `run()`: passed `lstatImpl` that finds the seam and `fakeSpawn({ status: 44 })`, `exitCode === 2`, `fetchCalls.length === 0`, `stderr` names `gemini-magora`. No real process starts, so it runs the same on Windows.
  - Parity: `readFileSync(new URL('../gemini_review.py', import.meta.url), 'utf8')` (as the existing DEFAULT_MODEL parity test does; never a cwd-relative path) includes `KEYCHAIN_SERVICE = "gemini-magora"` and `SECURITY_SEAM_VAR = "GEMINI_BILLING_SECURITY_BIN"`.
  - The existing `gemini: a missing key fails before any request` test keeps its assertion `/GEMINI_API_KEY/` (env branch).
- [ ] **Step 2: Run it** (`npm test`). Expected: FAIL: `gemini.loadKey is not a function`.
- [ ] **Step 3: Implement `loadKey` in `scripts/review/adapters/gemini.mjs`** per spec §4.2: seam = `env[SECURITY_SEAM_VAR] || process.env[SECURITY_SEAM_VAR] || SECURITY_BIN`; branch on `lstatImpl(security)`: no throw is the keychain branch, a throw with `code` `ENOENT` or `ENOTDIR` is the env branch, any other throw refuses with `could not check <security> (<code or 'error'>)` (amendment 2026-12-22); refusal order: `error.code === 'ETIMEDOUT'`, other `error`, `signal`, `status !== 0`, `TextDecoder('utf-8', { fatal: true })` throws, empty after `trim()`, then the check. Reasons start `No Gemini key for the Magora Project (keychain service gemini-magora): ` and end `Nothing was sent. Value withheld.` In `run()`, call it first and return `result({ exitCode: 2, stderr: error })` on refusal; `redact` uses the loaded key. Rewrite the header comment's key sentence.
- [ ] **Step 4: Run it** (`npm test`, `npm run lint:ratchet`). Expected: PASS, and the ratchet does not rise.
- [ ] **Step 5: Commit** (`feat(review): the Gemini adapter reads the gemini-magora keychain item on a Mac`).

### Task 3: Sabotage pass

**Files:**
- existing: `scripts/review/gemini_review.py`
- existing: `scripts/review/adapters/gemini.mjs`
- existing: `scripts/review/test_gemini_review.py`
- existing: `scripts/review/adapters/adapters.test.mjs`
- existing: `scripts/review/runner.test.mjs`
- command: `npm test`

**Interfaces:**
- Consumes: Tasks 1 and 2 as committed. Produces nothing new unless a row stays green.

- [ ] **Step 1:** For each row of spec §5 (1-8 in both languages where they apply, 9 in Python, 10 in each Node test module, 11 in both languages), copy the target file to a `mktemp` path, apply the mutation, run `npm test`, record the failing test names, restore from the copy, and confirm with `cmp -s` that the file is back.
- [ ] **Step 2:** Every row must redden at least one named test. A row that stays green is a test gap: add the missing test in the owning task's file, commit it (`test(review): ...`), and re-run that row.
- [ ] **Step 3:** `npm test` passes on the restored tree; `git status` shows no change. The table (row, mutation, the test that failed) goes in the PR body.

### Task 4 (operator): Live verification on the Mac mini

- [ ] **Step 1:** From the worktree, run a scratch script (not committed) that imports `load_key` and prints only `len(k)` and `hashlib.sha256(k.encode()).hexdigest()[:8]`; the same for Node `loadKey()` (`createHash('sha256').update(key).digest('hex').slice(0, 8)`). Expected: both fingerprints `221f4cb8`, equal lengths. The value is never printed.
- [ ] **Step 2:** One tiny real call: `printf 'diff --git a/x b/x\n+1\n' | python3 scripts/review/gemini_review.py "keychain billing check" --rules /dev/null`. Expected: exit 0 and a verdict line.
- [ ] **Step 3:** David confirms the request in The Magora Project's console (Google AI Studio usage or Cloud Console API metrics), at the time of Step 2.
