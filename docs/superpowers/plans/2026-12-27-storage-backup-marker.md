# storage-backup marker fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `storage-backup` run whose buckets all copy and check cleanly ends green, with a completion marker the job has read back from R2.

**Architecture:** One env setting stops rclone 1.60 sending the post-upload HEAD that R2 appears to refuse, and the marker step reads its object back before reporting success. Task 1 proves the cause with real rclone against a local fake R2 before anything changes; Task 2 makes the change with a committed stub-based test and proves it with Task 1's harness.

**Tech Stack:** GitHub Actions YAML, bash, rclone 1.60.1, Node (built-in modules only).

**Spec:** `docs/superpowers/specs/2026-12-27-storage-backup-marker-design.md`

## Global Constraints

- The setting is exactly `RCLONE_CONFIG_R2_NO_HEAD: 'true'`, on the `r2` remote only.
- rclone stays on the runner's 1.60 package; the version pin and the size-only gate do not change.
- The job never deletes anything.
- `Marked complete:` is printed only after the marker's content has been read back equal to `GITHUB_RUN_ID`.
- No production or R2 credentials in any test. Every test endpoint is `127.0.0.1`.
- `.github/**` and `scripts/ci/**` are control files: name both in the PR description. Depth label `subtle-correctness`.
- Not in scope: failure alerting (#143), #45, #119, an rclone upgrade.

## Review Focus

- A marker already exists for today: the run exits 0 with the existing warning and copies nothing (Task 2, case 8).
- `rcat` stores the marker and then reports failure, as on 2026-12-27: the run is red, with no `Marked complete` (Task 2, case 4).
- The workflow file is checked out with CRLF line endings: the test extracts the same script (Task 2, case 10).
- Several buckets, and only the first fails: no marker is written (Task 2, case 7).

---

### Task 1: Reproduce the 501 with real rclone 1.60.1

This task changes no repo file. Its deliverable is a harness in the session scratchpad and a recorded result.
**If Step 4 does not fail as described, stop: the cause in the spec's §1 is wrong and the design returns to review.**

**Files:**
- existing: `.github/workflows/storage-backup.yml`

**Interfaces:**
- Produces: `run-real.mjs`, run as `node run-real.mjs --rclone <path> --workflow <path> [--prev]`. It prints `exit <n>`, `head-501 <count>`, `copies <count>` and `marker <content or none>`, then the step's own output. `--prev` seeds an earlier dated prefix.

- [ ] **Step 1: Download rclone** v1.60.1 for this machine from `https://downloads.rclone.org/v1.60.1/` into its own new scratchpad directory. Check the zip against that directory's `SHA256SUMS` before unpacking. `rclone version` must print `rclone v1.60.1`. The runner's package is `1.60.1+dfsg-3ubuntu0.24.04.6`; record that the two builds differ.
- [ ] **Step 2: Write the fake S3 server** (Node `http`, `127.0.0.1`, port 0, in-memory, path-style addresses). One server serves two sets of buckets, chosen by access key ID: Supabase and R2. It handles ListBuckets, ListObjectsV2 with `prefix` and `delimiter`, GET, HEAD, PUT, and PUT with `x-amz-copy-source`. It returns the quoted MD5 as `ETag`. On the R2 side only, PUT returns an `x-amz-version-id` header, and a HEAD with a `versionId` query returns 501. Seed Supabase with two buckets: one holding 2 objects, the other 1.
- [ ] **Step 3: Write `run-real.mjs`.** It extracts the `run:` script and the `env:` block of the step named `Copy and check every bucket` from `--workflow`. It keeps every literal env value, replaces both endpoints with the fake server, and replaces each `${{ ... }}` value with a dummy. It sets `GITHUB_RUN_ID=4242`, puts `--rclone` first on `PATH`, points `RCLONE_CONFIG` at an empty file, and runs the script with `bash -e <file>`.
- [ ] **Step 4: Run it on the unmodified workflow.** Expected: `exit 1`; `head-501` at least 4 (3 objects and the marker); output containing `Post request rcat error: NotImplemented`; no `Marked complete`. The marker is expected to be stored (`marker 4242`), which would confirm the spec's §3.3. Record the actual value either way.
- [ ] **Step 5: Record** the command, the rclone version and the printed lines for the PR description. Nothing is committed.

### Task 2: Set `no_head`, read the marker back, document it

**Files:**
- modify: `.github/workflows/storage-backup.yml`
- create: `scripts/ci/storage-backup.test.mjs`
- modify: `docs/runbooks/storage-backup.md`
- existing: `scripts/ci/gemini-resolve.test.mjs`
- command: `node scripts/ci/storage-backup.test.mjs`
- command: `npm test`

**Interfaces:**
- Consumes: `run-real.mjs` from Task 1.
- Produces: `extractStep(yaml, name) -> { env: string, script: string } | null` in the test file. `env` is the text between the step's `env:` and `run: |` lines; `script` is the dedented body.

- [ ] **Step 1: Write the failing test.** Follow `scripts/ci/gemini-resolve.test.mjs`: the `ok(name, cond)` counter, normalising CRLF before extraction, and the pass/fail summary with exit code. On `win32`, run cases 9 and 10 only and print a SKIP line for the rest, because the step runs only on Ubuntu.

  Each run gets a temporary directory with an executable `rclone` stub (a Node script whose shebang is `process.execPath`) first on `PATH`. The stub appends each argv to a log, keeps markers as files, and reads its behaviour from `STUB_COPY`, `STUB_RCAT`, `STUB_CAT`, `STUB_MARKER_TODAY`. Defaults: two source buckets `b1` and `b2`, one object each with a valid 32-hex MD5; `check` prints `0 differences found`; no earlier prefix. Run the script with `bash -e <file>` and `GITHUB_RUN_ID=4242`.

  | # | Setup | Assertions |
  |---|---|---|
  | 1 | defaults | exit 0; stdout has `Marked complete: complete/<today>`; marker content trimmed is `4242`; `cat` logged after `rcat` |
  | 2 | `cat` prints nothing, exit 0 | exit non-zero; output has `::error::` and `complete/<today>`; no `Marked complete` |
  | 3 | `cat` prints `9999` | as case 2 |
  | 4 | `rcat` stores the marker, then exits 1 | exit non-zero; no `Marked complete` |
  | 5 | `cat` exits 1 | as case 2 |
  | 6 | `GITHUB_RUN_ID` empty, and again unset | exit non-zero; output has `::error::`; no `rcat` in the log |
  | 7 | `copy` exits 1 for `b1` only | exit non-zero; `copy` logged for `b2`; no `rcat` in the log |
  | 8 | today's marker already exists | exit 0; output has `::warning::`; no `copy` and no `rcat` in the log |
  | 9 | the step's `env` text | matches `/^ {10}RCLONE_CONFIG_R2_NO_HEAD: 'true'$/m` |
  | 10 | the workflow text converted to CRLF | `extractStep` returns the same `env` and `script` |

  `<today>` is the UTC date. Take it before and after the run and accept either, so a run across midnight does not fail.

- [ ] **Step 2: Run it** (`node scripts/ci/storage-backup.test.mjs`). Expected: FAIL on cases 1 (no `cat` in the log), 2, 3, 5, 6 and 9. Cases 4, 7, 8 and 10 already pass: they pin behaviour that must not change.
- [ ] **Step 3: Add the setting** after `RCLONE_CONFIG_R2_NO_CHECK_BUCKET`, with a comment saying: rclone 1.60 follows each upload with a HEAD for the returned version ID; R2 answers 501 (#143); the check and the MD5 comparison below, and the marker read-back, verify the copies instead; it can go when the rclone pin moves to 1.61 or later.
- [ ] **Step 4: Change the marker step.** Replace the last two commands of the script with:

  ```bash
  marker="complete/${today}"
  # An empty run id would let a missing marker, which can read as empty, compare equal.
  if [ -z "${GITHUB_RUN_ID:-}" ]; then
    echo "::error::GITHUB_RUN_ID is empty; ${marker} not written"
    exit 1
  fi
  printf '%s\n' "$GITHUB_RUN_ID" | rclone rcat "r2:${R2_BUCKET}/${marker}"
  # NO_HEAD means rclone did not look at the object after uploading it, so read it back. A run that
  # fails here may still leave the marker; the prefix it names passed every check above.
  if ! stored="$(rclone cat "r2:${R2_BUCKET}/${marker}")" || [ "$stored" != "$GITHUB_RUN_ID" ]; then
    echo "::error::${marker} did not read back as this run's id"
    exit 1
  fi
  echo "Marked complete: ${marker} (prefix nightly/${today}/)"
  ```

- [ ] **Step 5: Run the test.** Expected: every case passes. Then sabotage a copy of the workflow three ways and see the test fail each time: delete the setting (case 9), make the read-back condition always false (cases 2, 3 and 5), and delete the empty-ID guard (case 6). Restore from the copy and confirm with `cmp`.
- [ ] **Step 6: Run Task 1's harness on the changed workflow.** Expected without `--prev`: `exit 0`, `head-501 0`, `marker 4242`, `Marked complete`. Expected with `--prev`, where the earlier prefix holds identical objects: the same, with `copies` at least 1, showing the `--copy-dest` path ran. Record both for the PR description.
- [ ] **Step 7: Update the runbook.** In "What the job copies", after the sentence that defines the completion marker, state that the job reads the marker back and requires this run's ID before it reports success. In "Retention and lock", after the same-day re-run text, state that a run that fails at the marker step may still have stored the marker, that its prefix passed every check, and that a same-day re-run then copies nothing and exits 0. In "Operator setup (once)", beside the rclone 1.60 paragraph, state why the R2 remote sets `no_head`, what verifies the copies instead, and that the setting can go at 1.61 or later.
- [ ] **Step 8: Run `npm ci`, then `npm test`.** Expected: exit 0, with `scripts/ci/storage-backup.test.mjs` in the output. Run `npm run lint:ratchet`. Expected: exit 0.
- [ ] **Step 9: Commit** (`fix(ci): storage-backup confirms its marker on R2 (#143)`).

### Task 3 (operator): Prove it in production, after merge

- [ ] **Step 1:** On a UTC date with no `complete/<date>` marker, David starts `storage-backup` on `main` from the Actions tab, or lets that night's scheduled run do it. Agents' tokens cannot dispatch it.
- [ ] **Step 2:** Read the log. Required: conclusion `success`, no `501`, `0 differences found` for each bucket, and `Marked complete: complete/<date>`. A run that shows the "already marked complete" warning proves nothing; wait for the next UTC date.
- [ ] **Step 3:** Record the run ID on #143 and tick its first two items. Failure alerting is the third item; David decides whether it stays in #143 or moves to its own issue.
