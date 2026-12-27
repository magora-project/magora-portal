# Local Gemini reviewer reads the gemini-magora keychain item — design

- **Date:** 2026-12-21
- **Status:** draft. The design David approved in the 2026-12-21 session, written up for review.
- **Amended** 2026-12-21 (§4.2, §4.3, §5): writing the plan found that `runner.test.mjs` reaches the
  Gemini adapter with its own `env`, so the Node seam falls back to `process.env`.
- **Amended** 2026-12-26 (§3, §4.1-§4.3, §5, §6; issue #147, design David approved 2026-12-26): the
  keychain read uses `-g`, whose output says how the value is encoded, instead of `-w`, which
  hex-encodes a non-printable value with no marker; the check also refuses control characters.
- **Lane:** Specced. Depth `subtle-correctness` (`scripts/review/**` is a control file).
- **Source:** claude-config plan `docs/superpowers/plans/2026-09-28-gemini-per-project-keys.md`,
  step C5b, row "magora-portal CI and local `scripts/review/gemini_review.py`" (spec
  `docs/superpowers/specs/2026-09-28-gemini-per-project-keys-design.md` §3). Reference
  implementation: method-project PR #7324 (plan step B1), merge commit `01553efe69`.

This document specifies; it implements nothing.

## 1. Why

Two local callers in this repo send a Gemini request, and both take the key from the environment
alone:

1. `scripts/review/gemini_review.py` `main()` reads `os.environ.get("GEMINI_API_KEY")`.
2. `scripts/review/adapters/gemini.mjs` `run()` reads `env.GEMINI_API_KEY`. This is the adapter
   `npm run review -- run ... --reviewer gemini` uses, the process's Google-vendor reviewer
   (`.claude/rules/process.md` § Review slots and dispatch).

On David's Mac mini the terminal's environment carries whatever key the shell profile or the
launching terminal set (the Shuksan key from `~/.gemini/.env`, or the Method Project key in an
older terminal). A local review therefore bills some other Google project, never The Magora
Project. The keychain item `gemini-magora` (fingerprint `221f4cb8`) already holds the Magora key on
that machine.

## 2. Goal and non-goals

**Goal.** On a Mac, both callers use the `gemini-magora` keychain item and nothing else; a key
that cannot be read refuses the run. Off a Mac (CI, a cloud container), both read
`GEMINI_API_KEY` as today.

**Non-goals.**

- CI is unchanged. `.github/workflows/gemini-review.yml` runs on Ubuntu, where `/usr/bin/security`
  does not exist, so it keeps the `GEMINI_API_KEY` repository secret. The workflow is not edited.
- No routing between Google projects. This repo always bills Magora, so there is one service name
  and no router (as in B1).
- `curl -H` still carries the key on the Python's argv (method-project issue #7319, the same
  residual B1 left). Not changed here.
- The 1Password route (`op run --env-file=env/<env>.env`, `docs/runbooks/secrets-inventory.md`
  row `GEMINI_API_KEY`) is not a local source for these two callers: on a Mac the env value is
  ignored, by design, so that no terminal's key can bill the wrong project.

## 3. The rule

Both callers implement the same resolution, B1's `load_key()`:

1. `security` is `GEMINI_BILLING_SECURITY_BIN` if that variable is set and non-empty, else the
   absolute path `/usr/bin/security`. The variable is a test seam (same name as B1 and
   claude-config); it replaces the binary run **and** the path whose existence picks the branch.
   Accepted residual (as in B1): a stray production export redirects the binary.
2. **Keychain branch**, when that path exists (`os.lstat` / `lstatSync` succeeds, so a dangling
   link also counts): run `[security, "find-generic-password", "-g", "-s", "gemini-magora"]`, stdin closed,
   stdout and stderr captured, timeout 10 s. The lookup matches the service only, across the
   keychain search list (claude-config spec §3). *(Amendment 2026-12-26, #147: `-g`, not `-w`.)*
   **Output.** `-g` prints the item's attributes on stdout, which is captured and discarded, never
   decoded or printed. It prints the value on stderr as one line, `password: "<V>"`, when every
   byte of the value is 0x20-0x7E and none is a backslash, with nothing inside the quotes escaped
   (`a"b"c` prints as `password: "a"b"c"`); every other value prints as `password: 0x<HEX>`,
   sometimes followed by two spaces and an escaped rendering, and an empty value as
   `password: `. `-w` prints a quoted-form value as is and every other value as bare lowercase
   hex, so a stored tab and newline and a stored `090a` both print `090a`; `-g` tells them apart.
   (Measured 2026-12-26 with `/usr/bin/security` on macOS 27.0.1, in a throwaway keychain.)
   **Parse.** Decode stderr as UTF-8, split it on `\n`, and take the one line that starts with
   `password:`. That line must be exactly `password: "` + V + `"` with V non-empty; V is the
   value, verbatim, not stripped. A `0x` line refuses as not printable ASCII; `password: ` refuses
   as empty; any other line shape, or zero or two or more `password:` lines, refuses as
   unexpected output. A hex-shaped printable key such as `090a` arrives quoted and is accepted.
   It refuses, with no fallback to `GEMINI_API_KEY`, when:
   - the read times out;
   - the binary exists but cannot be launched;
   - `security` exits non-zero (a missing item exits 44);
   - stderr is not UTF-8;
   - the `password:` line is missing, repeated, or not of the quoted form (the `0x` form, the
     empty form, any other shape);
   - the value fails the check in item 4.
3. **Environment branch**, when that path does not exist: the value is `GEMINI_API_KEY`, stripped.
   Unset or empty refuses. "Does not exist" means the `lstat` of the path failed with `ENOENT` or
   `ENOTDIR` (`FileNotFoundError` / `NotADirectoryError` in Python). Any other `lstat` failure
   (for example `EACCES` or `EIO`) leaves the path's existence unknown, so it refuses with exit 2
   and never reads `GEMINI_API_KEY` *(amendment 2026-12-22, PR #139 review)*.
4. **Check** (`_check`, both branches): the value is refused if it contains any whitespace
   character, any control character (a code point below U+0020, or U+007F; this includes NUL),
   or any character outside latin-1. The key goes into an HTTP header; a newline would inject
   one, and Node rejects a control character (`ERR_INVALID_CHAR`) and Python's `subprocess` a
   NUL (`ValueError`) only after the run has started, as exit 1 *(control characters: amendment
   2026-12-26, #147)*. Through the real CLI the keychain branch cannot yield a control character
   (item 2's quoted form excludes them), so there the check guards against a fake or a changed
   CLI; the environment branch can yield all but NUL.

**Refusal.** The Python `main()` prints one line to stderr and returns 2, the script's documented
usage code; nothing is sent. The Node `run()` returns `{ exitCode: 2, stderr: <reason> }` before
the size check and before any request, the shape it returns today for a missing key. The reason
names the service `gemini-magora`, the cause, and for a check failure the value's length. It never
includes the value, nor anything `security` printed on stdout or stderr.

## 4. Changes

### 4.1 `scripts/review/gemini_review.py`

- Add `SECURITY_BIN`, `SECURITY_TIMEOUT = 10`, `KEYCHAIN_SERVICE = "gemini-magora"`,
  `SECURITY_SEAM_VAR = "GEMINI_BILLING_SECURITY_BIN"`, `class KeyUnavailable(RuntimeError)`,
  `_unavailable()`, `_check()` and `load_key()`, as B1, with "Method Project" replaced by
  "Magora Project".
- `main()` calls `load_key()` where it read the environment, catches `KeyUnavailable`, prints it
  to stderr and returns 2. The call stays where the old check is (before stdin is read).
- The module docstring's "It needs only `python3`, `curl` and `GEMINI_API_KEY`" names the keychain
  item on a Mac.
- *(Amendment 2026-12-26, #147.)* `load_key()` runs `-g` and passes the decoded stderr to a new
  `_parse_g(text) -> str`, which applies §3 item 2's parse and raises `KeyUnavailable`; stdout
  is not read. `_check()` adds the control-character refusal of §3 item 4.

### 4.2 `scripts/review/adapters/gemini.mjs`

- Export `KEYCHAIN_SERVICE = 'gemini-magora'`, `SECURITY_SEAM_VAR`, and
  `loadKey({ env, spawnSyncImpl = spawnSync, lstatImpl })`, returning `{ key }` or
  `{ error: <reason> }`. The seam is `env[SECURITY_SEAM_VAR]` if non-empty, else
  `process.env[SECURITY_SEAM_VAR]`, so a test module that sets it once in `process.env` covers
  every caller, including those that inject their own `env` (the runner tests do). It uses
  `spawnSync` with
  `stdio: ['ignore', 'pipe', 'pipe']` and `timeout: 10_000`. A timeout is `result.error.code ===
  'ETIMEDOUT'`; any other `result.error` is a launch failure; a non-null `result.signal` with no
  error is a failure; then `result.status !== 0`. UTF-8 is decoded with
  `new TextDecoder('utf-8', { fatal: true })`.
- *(Amendment 2026-12-26, #147.)* `loadKey` runs `-g`, decodes `result.stderr` (not `stdout`,
  which it never reads), and passes it to a new `parseG(text)` returning `{ value }` or
  `{ error }`, the same parse as `_parse_g`. `checkKey` adds the control-character refusal.
- `run()` calls `loadKey({ env })` first; on `error` it returns `result({ exitCode: 2, stderr })`.
  `redact()` uses the loaded key.
- The header comment says where the key comes from.

### 4.3 Tests

**Python**, new `scripts/review/test_gemini_review.py` (unittest):

- `setUpModule` saves the seam and sets it to `/nonexistent/gemini-billing-test/security`;
  `tearDownModule` restores it. No test reaches the real keychain.
- A `_fake_security(test, value=None, script=None, mode=0o700)` helper writes an `sh` script in a
  temp dir that serves `find-generic-password -w -s gemini-magora`, exits 44 otherwise, and
  records its argv; it points the seam at it for the one test.
- `TestKeyResolution`, B1's cases adapted:
  1. keychain value returned, argv exactly `find-generic-password -w -s gemini-magora`;
  2. keychain wins over a set `GEMINI_API_KEY`;
  3. missing item (exit 44) refuses with no env fallback, message names `gemini-magora`;
  4. empty value refuses;
  5. timeout refuses (a fake that sleeps past a patched `SECURITY_TIMEOUT`);
  6. non-UTF-8 output refuses;
  7. internal whitespace and non-latin-1 refuse, in both branches, message carries the length
     not the value;
  8. environment branch (seam at a missing path): `GEMINI_API_KEY` used, unset refuses;
  9. an unlaunchable seam (exists, not executable) refuses;
  9a. an `lstat` failure other than absence (a patched `os.lstat` raising `PermissionError`)
      refuses with `GEMINI_API_KEY` set and runs nothing; `NotADirectoryError` takes the
      environment branch *(amendment 2026-12-22)*;
  10. no output: on success and on every refusal, captured stdout and stderr (through `load_key()`
      and through `main()`) contain neither the value nor what the fake printed on stderr.
- `main()` returns 2 on `KeyUnavailable` and sends nothing (the transport is patched to fail the
  test if called).
- *(Amendment 2026-12-26, #147.)* The fake serves `find-generic-password -g -s gemini-magora`
  instead, and takes the value as raw bytes. It renders them as §3 item 2 measured: the quoted
  line on stderr when every byte is 0x20-0x7E and none is a backslash, otherwise
  `password: 0x<UPPER HEX>`, and `password: ` for an empty value; it also prints attribute lines
  on stdout. A `stderr=` override emits a given stderr verbatim. Case 1's argv is
  `find-generic-password -g -s gemini-magora`; case 6 is non-UTF-8 stderr. New cases:
  11. a stored tab and newline (`0x090A`) refuses as not printable ASCII; a printable `090a`
      is returned; `a"b"c` is returned verbatim; a stored U+007F (`0x7F`) and a stored backslash
      refuse; a stored `" abc"` (quoted) refuses in the check, unstripped;
  12. `password: ` refuses as empty; stderr with no `password:` line, or with two, refuses as
      unexpected output; so does `password: "abc` (no closing quote);
  13. U+0001 and U+007F in `GEMINI_API_KEY` refuse with the length and not the value, through
      `load_key()` and through `main()` (exit 2, transport never called);
  14. an override emitting `password: "a<NUL>b"` refuses, and `main()` returns 2 without
      running curl (issue #147 finding 2);
  case 10 also covers the attribute lines the fake prints on stdout.

**Shim**, new `scripts/review/gemini_review_py.test.mjs`: runs
`python3 -I -m unittest discover -s scripts/review -p 'test_gemini_review.py'` from the repo root
with the test dir on the import path, inherits stdio, and fails on a non-zero exit or a launch
error. So `npm test` and CI run the Python tests.

**Node**, in `scripts/review/adapters/adapters.test.mjs`:

- The module sets `process.env.GEMINI_BILLING_SECURITY_BIN` to
  `/nonexistent/gemini-billing-test/security` at load, so every existing Gemini call takes the
  environment branch whatever `env` it passes.
- `loadKey` takes the seam from `env` over `process.env`, and from `process.env` when `env` lacks it.
- `loadKey` cases mirroring the Python list, with a fake `spawnSyncImpl`/`lstatImpl` (no real
  process): argv and options (`stdio[0] === 'ignore'`, `timeout`), keychain wins over env, every
  refusal, no fallback, the env branch. An `lstatImpl` error with code `EACCES`, or with no code,
  refuses without spawning; `ENOTDIR` takes the env branch *(amendment 2026-12-22)*.
- `run()`: a refusal returns exit 2 and never calls `fetchImpl`; the reason contains neither the
  value nor the fake's stderr.
- Parity: `KEYCHAIN_SERVICE` and `SECURITY_SEAM_VAR` appear verbatim in `gemini_review.py`.
- *(Amendment 2026-12-26, #147.)* The fake `spawnSyncImpl` renders `-g` output with the same
  rule as the Python fake, and the argv test expects `-g`. Cases 11-14 are mirrored (case 14 as
  a `loadKey` refusal, and `run()` exit 2 with `fetchImpl` never called), plus U+0001 and U+007F
  through `run()`.

**Node**, in `scripts/review/runner.test.mjs`: it reaches the Gemini adapter through the runner
with `env: { GEMINI_API_KEY: 'KEY123' }` (the completeness and `--reviewer gemini` tests). It sets
the same `process.env` seam at load, so those tests stay on the environment branch.

### 4.4 Docs

The two header comments above. No runbook names the local key source today; none is added.

## 5. Sabotage pass

Each mutation is applied alone, the suite is run, the mutation reverted (restored from a file
copy). Each must turn at least one test red, in the language it applies to:

| # | Mutation | Expected red |
|---|---|---|
| 1 | Keychain failure falls back to `GEMINI_API_KEY` | missing-item test |
| 2 | Print `security`'s stdout | no-output test |
| 3 | Include `security`'s stderr in the reason | no-output test |
| 4 | Drop `_check` | whitespace / latin-1 tests |
| 5 | Drop the timeout | timeout test |
| 6 | `security` by relative name | argv test |
| 7 | Wrong service name | argv / parity test |
| 8 | Read the env first when both are present | keychain-wins test |
| 9 | Python: `setUpModule` no longer sets the seam | isolation guard |
| 10 | Node: `adapters.test.mjs` or `runner.test.mjs` no longer sets the seam | isolation test in that module |
| 11 | Any `lstat` failure selects the environment branch (both languages) | `lstat`-error tests (9a, Node) *(amendment 2026-12-22)* |
| 12 | Drop the control-character refusal (both languages) | U+0001 / U+007F and NUL tests (13, 14) *(amendment 2026-12-26)* |
| 13 | Decode the `0x` form and accept it as the value | hex-refusal test (11) *(amendment 2026-12-26)* |
| 14 | Take the first `password:` line instead of requiring exactly one | two-lines test (12) *(amendment 2026-12-26)* |
| 15 | Read with `-w` again | argv test (1) *(amendment 2026-12-26)* |
| 16 | Strip the quoted value | `" abc"` test (11) *(amendment 2026-12-26)* |
| 17 | Read the value from stdout instead of stderr | keychain-value test (1) *(amendment 2026-12-26)* |

**Seam isolation** has its own tests, so rows 9 and 10 can redden without the sabotage run
touching the real keychain:

- Python: `setUpModule` also patches `subprocess.run` with a wrapper that fails the test if
  `argv[0]` is `/usr/bin/security` or is not an absolute path (so a bare `security`, as in row 6,
  can never resolve through `PATH` to the real binary; amendment 2026-12-22), and delegates
  otherwise; a module-level test asserts the seam
  is set to the missing path. Row 9 reddens that test, and the guard stops any real read.
- Node: `adapters.test.mjs` and `runner.test.mjs` each assert, before their first Gemini call,
  that `process.env.GEMINI_BILLING_SECURITY_BIN` is the missing path, and exit non-zero at once
  if not, so row 10 fails before any real read. `loadKey` tests use fakes only, so they never
  start a process.

The table and its results go in the PR.

## 6. Verification

From a local checkout on the Mac mini, print only `len(load_key())` and the first 8 hex characters
of the SHA-256 of the value with no trailing newline; expect fingerprint `221f4cb8` (claude-config
memory `credential-homes-and-rotation-method`). Do the same for the Node `loadKey()`. Then make one
tiny real review call through `gemini_review.py`; David confirms it in the Magora Project console.
No key value is printed at any step.

*(Amendment 2026-12-26, #147.)* Repeat the two fingerprint checks after the `-g` change; both must
still give `221f4cb8`. Also record whether `-g` raised a keychain access prompt for the item
; it is the same binary reading the same secret, so none is expected, but that is
unverified until this run. If one appears, stop and decide with David before merging.

## 7. Afterwards

After merge, a `docs-only` claude-config PR ticks the magora-portal local row in plan step C5b.
