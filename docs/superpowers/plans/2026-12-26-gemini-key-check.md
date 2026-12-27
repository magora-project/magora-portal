# Gemini key loaders: `-g` read and control-character refusal (#147) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Both Gemini key loaders refuse, with exit 2 and before anything is sent, a keychain value that `security` had to encode and any key holding a control character.

**Architecture:** The rule (spec §3 items 2 and 4) is written once per language, as today. Each loader runs `security` with `-g` instead of `-w`, parses the one `password:` line on stderr with a new pure function (`_parse_g` / `parseG`), and passes the value to the existing check, which gains a control-character refusal. The test fakes render `-g` output the way the spec measured it.

**Tech Stack:** Python 3 stdlib (`subprocess`, `unittest`), Node ESM (`spawnSync`, `TextDecoder`), `/usr/bin/security`.

**Spec:** `docs/superpowers/specs/2026-12-21-gemini-magora-keychain-design.md`, the parts marked "amendment 2026-12-26, #147". The original build is `docs/superpowers/plans/2026-12-21-gemini-magora-keychain.md` (landed in #139); this plan changes that code and does not amend that plan.

## Global Constraints

- Lookup argv after the binary: `find-generic-password -g -s gemini-magora`. Stdin closed, stdout and stderr captured, timeout 10 s, no fallback to `GEMINI_API_KEY`: all unchanged.
- Stdout is never decoded, read or printed.
- Parse: decode stderr as strict UTF-8, split on `\n` only (not `splitlines()`, not `/\r?\n/`), take the lines starting `password:`. There must be exactly one, and it must be `password: "` + V + `"` with V non-empty. V is returned verbatim: not stripped, not unescaped. Other stderr lines are ignored.
- Refusal causes, the same words in both languages (they sit inside the existing `No Gemini key for the Magora Project (keychain service gemini-magora): <cause>. Nothing was sent. Value withheld.`):
  - line starts `password: 0x`: `the keychain value is not printable ASCII`
  - line is exactly `password: `: `the keychain item is empty`
  - zero or several `password:` lines, or any other shape: `security printed unexpected output`
  - stderr is not UTF-8: `security printed output that is not UTF-8 text`
  - control character: `the key contains a control character (length=<code points>)`
- Check order: whitespace, then control character (below U+0020, or U+007F), then outside latin-1. U+0009-U+000D and U+001C-U+001F therefore keep the whitespace message.
- The environment branch still strips `GEMINI_API_KEY` before the check.
- No reason, exception or stream carries the value, or anything `security` printed.
- Tests never reach the real keychain. Nobody runs `security ... -g` or `-w` on `gemini-magora` by hand: both print the key.
- `.github/workflows/gemini-review.yml` is not edited.
- Both languages test the same twelve stderr values that must refuse as unexpected output:

```python
UNEXPECTED = [
    b"", b"SENT\n", b'password: "SENT\n', b'password: "\n', b'password: ""\n',
    b"password:\n", b"password: SENT\n", b'password: "SENT"\r\n', b' password: "SENT"\n',
    b'\xef\xbb\xbfpassword: "SENT"\n', b'password: "SENT"\npassword: "SENT"\n',
    b'password: "SENT"\npassword: 0x090A\n',
]
```

## Review Focus

- `password: "` (one quote): it both starts with the prefix and ends with a quote, so a careless check accepts it. Must refuse as unexpected output. Pinned in Tasks 1 and 2.
- `password: 0x090A  "\011\012"`: the hex form with its escaped rendering ends in a quote. Must refuse as not printable ASCII. Pinned in Tasks 1 and 2.
- A printable key that looks encoded (`090a`, `0x41`) must be accepted: it arrives quoted. Pinned in Tasks 1 and 2.
- A key pasted with a trailing space was silently trimmed under `-w` and now refuses as whitespace (spec §3: verbatim, not stripped). Pinned in Tasks 1 and 2.
- A keychain access prompt that nobody answers must end as a timeout refusal, not a hang. Pinned by the existing timeout tests, whose fakes must now print a valid `-g` line after the sleep so only the timeout can refuse.

---

### Task 1: Python loader

**Files:**
- modify: `scripts/review/gemini_review.py`
- modify: `scripts/review/test_gemini_review.py`
- command: `npm test`

**Interfaces:**
- Produces: `_parse_g(text: str) -> str`, raising `KeyUnavailable`. `_check(value: str) -> str` and `load_key() -> str` keep their signatures. Task 2 mirrors the causes in Global Constraints; it imports nothing from here.

- [ ] **Step 1: Make the fake speak `-g`** in `test_gemini_review.py`.
  - `_render_g(value: bytes) -> bytes`: `b'password: "' + value + b'"\n'` when `value` is non-empty and every byte is 0x20-0x7E and none is 0x5C; `b"password: \n"` when empty; else `b"password: 0x" + value.hex().upper().encode() + b"\n"`.
  - `_fake_security(test, value=None, script=None, mode=0o700, stderr: bytes | None = None)`: serves only `find-generic-password -g -s gemini-magora`, else exits 44. On a hit it prints the attribute lines `keychain: "SECRET-ATTR"` and `    "svce"<blob>="gemini-magora"` on stdout. On stderr it prints `stderr` verbatim when given, else the line `SECRET-STDERR` followed by `_render_g(value)`. An argv miss still prints `SECRET-STDERR`. Update its docstring.
  - The two `sleep 5` scripts print `password: "valid-key"` and `password: "VALUE-SENTINEL"` to stderr after the sleep; the `failing` script prints `password: "SECRET-VALUE-9"` to stderr and exits 1.
- [ ] **Step 2: Update the existing tests.**
  - `test_keychain_value_is_returned_and_argv_is_exact` expects `-g`.
  - `test_non_utf8_refuses`, and the non-UTF-8 cases in `test_nothing_is_printed` and `TestMain`, use `stderr=b'password: "\xff\xfe"\n'`; the first asserts `not UTF-8`.
  - `_both_branches`: the keychain arm uses `stderr=b'password: "' + value.encode() + b'"\n'`, so whitespace, U+0085, U+001F, U+4E2D and U+FEFF still reach `_check` and still assert `length=`. (Through the real CLI all but the space arrive as hex; Step 3 covers that.)
  - `test_empty_value_refuses` asserts `item is empty`.
  - `TestMain`'s `non-latin-1` case becomes two: `value=v + "\u4e2d".encode()` (hex form) and the same bytes quoted through `stderr=`.
  - `_refuses` and `test_nothing_is_printed` also assert `SECRET-ATTR` appears in no stream or message.
- [ ] **Step 3: Write the new tests** in `TestKeyResolution`. "Refuses with X" means `KeyUnavailable` whose message contains X, with `GEMINI_API_KEY=env-key` set and `env-key` absent from the message.
  - `test_hex_form_refuses` (case 11): for `value` in `b"\t\n"`, `b"SENT\x7f"`, `b"SENT\\x"`, `"SENT\u4e2d".encode()`: refuses with `not printable ASCII`; `SENT` and `value.hex().upper()` are absent. Also `stderr=b'password: 0x090A  "\\011\\012"\n'`.
  - `test_quoted_form_is_returned_verbatim` (case 11): `b"090a"`, `b"0x41"`, `b'a"b"c'`, `b'"'` each return themselves.
  - `test_edge_space_is_not_stripped` (case 11): `b" abc"` and `b"abc "` refuse with `length=4`.
  - `test_unexpected_output_refuses` (case 12): each entry of `UNEXPECTED` (Global Constraints) as `stderr=` refuses with `unexpected output`, and `SENT` is absent.
  - `test_control_characters_refuse_in_both_branches` (cases 13, 14): `_both_branches("SENT\x01SENT")` and `_both_branches("SENT\x7fSENT")`, plus the keychain arm alone with `stderr=b'password: "SENT\x00SENT"\n'` (an environment variable cannot hold NUL). Each asserts `control character` and `length=9`.
  - `TestMain` cases: `hex form` (`value=v + b"\t"`), `unexpected output` (`stderr=b'password: "VALUE-SENTINEL\n'`), `NUL` (`stderr=b'password: "VALUE-SENTINEL\x00b"\n'`), `env U+0001` and `env U+007F` (seam left at the missing path, `GEMINI_API_KEY` set to `VALUE-SENTINEL` plus the character). `_refuses` already asserts exit 2, no `run_once` call, stdin unread and no leak.
- [ ] **Step 4: Run it** (`npm test`). Expected: FAIL in the Python shim only: the loader still sends `-w`, so the fake exits 44.
- [ ] **Step 5: Implement** in `gemini_review.py`: `_parse_g` per Global Constraints; `load_key()` runs `-g` and returns `_check(_parse_g(<stderr decoded as strict UTF-8>))`, with the strip and the empty test on the keychain branch removed; `_check` gains the control-character refusal in the stated order. `_check`'s docstring names control characters. A comment at the call says why `-g`: `-w` prints an unprintable value as unmarked hex. Keep the `nosemgrep` comment on `subprocess.run`.
- [ ] **Step 6: Run it** (`npm test`). Expected: PASS, with every test above listed `ok` by the shim.
- [ ] **Step 7: Commit** (`fix(review): gemini_review.py reads the key with -g and refuses control characters (#147)`).

### Task 2: Node loader

**Files:**
- modify: `scripts/review/adapters/gemini.mjs`
- modify: `scripts/review/adapters/adapters.test.mjs`
- command: `npm test`
- command: `npm run lint:ratchet`

**Interfaces:**
- Consumes: the causes and check order in Global Constraints.
- Produces: `export const parseG = (text) => ({ value } | { error })`. `loadKey` and `run` keep their signatures.

- [ ] **Step 1: Make the fake speak `-g`** in the `loadKey` block of `adapters.test.mjs`.
  - `renderG(value: string | Buffer) -> Buffer`: the same rule as Task 1's `_render_g`.
  - `quoted(s) -> Buffer`: `password: "` + s + `"\n`, whatever the bytes.
  - `fakeSpawn({ value = 'k-abc', stderr = Buffer.concat([Buffer.from('SECRET-STDERR\n'), renderG(value)]), stdout = Buffer.from('keychain: "SECRET-ATTR"\n    "svce"<blob>="gemini-magora"\n'), status = 0, error, signal = null } = {})`.
  - Replace every use of `stdout:` as the value source, including the `capture` loop (drop its `stdout` default) and `viaKc` (`value: 'KC-KEY'`).
- [ ] **Step 2: Update the existing assertions.**
  - The argv test expects `['find-generic-password', '-g', '-s', 'gemini-magora']`; `the keychain value is returned, trimmed` is renamed `the keychain value is returned`.
  - `refusals`: `non-UTF-8` is `stderr: Buffer.from([0xff, 0xfe])`; `empty` is `value: ''`; `whitespace-only` is `value: ' '` with `/internal whitespace.*length=1\)/`; the internal-space, U+0085, U+001F, latin-1 and U+FEFF rows use `stderr: quoted(...)` and keep their causes; the three "beats a valid status" rows use `value: 'SENTkey'`.
  - `a keychain value is not BOM-stripped by the decoder` uses stderr U+FEFF + `password: "abc"\n` and expects `/unexpected output/`.
  - The leak lists in the `refusals` loop and the `capture` loop gain `SECRET-ATTR`; the `capture` loop's list also gains `SENT`.
- [ ] **Step 3: Write the new cases.** Refusals go in the `refusals` table, so the no-leak, no-fallback and `run()` silence loops cover them.
  - Case 11, `/not printable ASCII/`: `value` of `'\t\n'`, `'SENT\u007f'`, `'SENT\\x'`, `'SENT\u4e2d'`; `stderr` of `password: 0x090A  "\011\012"\n` (literal backslashes).
  - Case 11, accepted: `'090a'`, `'0x41'`, `'a"b"c'`, `'"'` are each returned verbatim as `key`.
  - Case 11, `/internal whitespace.*length=4/`: `value` of `' abc'` and `'abc '`.
  - Case 12, `/unexpected output/`: the twelve `UNEXPECTED` values (Global Constraints), as Buffers.
  - Cases 13 and 14, `/control character.*length=9/`: `stderr: quoted(...)` of `'SENT\u0001SENT'`, `'SENT\u007fSENT'`, `'SENT\u0000SENT'`; the same three through `envOnly`, with `SENT` absent from the error.
  - `gemini run: a control character in GEMINI_API_KEY is exit 2 and sends nothing`: for U+0001 and U+007F with `env: { GEMINI_API_KEY }` and `lstatImpl: lstatNone`: `exitCode === 2`, `fetchCalls.length` unchanged, `/control character/` in `stderr`, value absent.
  - `gemini run: a NUL in the keychain value is exit 2 and sends nothing`: the same assertions with `stderr: quoted('SENT\u0000SENT')` and `lstatFinds(SEAM)`.
  - In source, write every control character as an escape, never as a literal byte.
- [ ] **Step 4: Run it** (`npm test`). Expected: FAIL in `adapters.test.mjs`: argv is still `-w`, and values are read from stdout.
- [ ] **Step 5: Implement** in `gemini.mjs`: `parseG` per Global Constraints; `loadKey` runs `-g`, decodes `r.stderr` with the existing `TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`, returns `parseG`'s error or `checkKey(value)`, and no longer reads `r.stdout` or strips the keychain value; `checkKey` gains the control-character refusal, with `[...value].length`. Update the comments on `checkKey` and `loadKey`, with the same reason for `-g` as Task 1. If ESLint's `no-control-regex` would fire, compare code points instead of using a regex.
- [ ] **Step 6: Run it** (`npm test`, then `npm run lint:ratchet`). Expected: PASS, and no rule's count rises.
- [ ] **Step 7: Commit** (`fix(review): the Gemini adapter reads the key with -g and refuses control characters (#147)`).

### Task 3: Sabotage pass

**Files:**
- existing: `scripts/review/gemini_review.py`
- existing: `scripts/review/adapters/gemini.mjs`
- existing: `scripts/review/test_gemini_review.py`
- existing: `scripts/review/adapters/adapters.test.mjs`
- existing: `scripts/review/runner.test.mjs`
- command: `npm test`

**Interfaces:**
- Consumes: Tasks 1 and 2 as committed. Produces the results table for the PR body.

- [ ] **Step 1:** Run every row of spec §5, 1-17, not only the new ones: the fakes changed, so the old rows' earlier results no longer hold. Rows 1-8 and 11-17 run in each language separately; row 9 in Python; row 10 in each Node test module. For each: copy the target to a `mktemp` path, apply the one mutation, run `npm test`, record the failing test names, restore from the copy, and confirm with `cmp -s`.
- [ ] **Step 2:** Each run must redden the test its row names. A row that stays green is a test gap: add the test to the owning task's test file, commit it (`test(review): ...`), and re-run the row.
- [ ] **Step 3:** `npm test` passes on the restored tree and `git status` is clean. The table (row, language, mutation, failing test) goes in the PR body.

### Task 4 (operator): Live check on the Mac mini

Run after Task 3 and before pre-push review: the `completeness` reviewer is Gemini, so it would otherwise be the first live use of the new read.

- [ ] **Step 1:** With David at the screen, and with `GEMINI_BILLING_SECURITY_BIN` unset, run a scratch script (not committed) that calls Python `load_key()` and prints only `len(k)` and `hashlib.sha256(k.encode()).hexdigest()[:8]`; then the same for Node `loadKey()`. Expected: `221f4cb8` from both, with equal lengths. On a refusal, print the reason only.
- [ ] **Step 2:** David says whether a keychain access prompt appeared. None is expected, but that is unverified until now. An unanswered prompt shows up as `timed out after 10s`. If one appeared, stop and decide with David before going on.
- [ ] **Step 3:** Record both fingerprints and the prompt result in the PR body.
