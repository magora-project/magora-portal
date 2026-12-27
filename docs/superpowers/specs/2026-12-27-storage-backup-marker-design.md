# storage-backup: finish the run on R2 — design

- **Date:** 2026-12-27
- **Status:** draft. David approved the design (option A) in the 2026-12-27 session.
- **Lane:** Specced. Depth `subtle-correctness` (it edits `.github/**`, a control file).
- **Issue:** #143.

This document specifies; it implements nothing.

## 1. Why

`storage-backup` has never succeeded. Until 2026-12-27 its R2 settings were empty. With them set, run
52162558441 (2026-12-27) copied all 10 objects in the 3 buckets and passed every per-bucket check
(0 differences), then failed writing the completion marker:

```text
ERROR : 2026-12-27: Post request rcat error: NotImplemented: Not Implemented
	status code: 501
```

Every object upload in that run logged the same 501. `rclone copy` retried, found the objects already in
R2 and matching, and passed. `rclone rcat`, which writes the marker, did not recover, so the job failed.

**Cause (inferred, not yet reproduced).** The runner's rclone is 1.60 (Ubuntu 24.04's package). In
v1.60.1, `Object.Update` in `backend/s3/s3.go` stores the version ID the upload response returned, then
sends a HEAD for the object with that `versionId`. R2 answering that HEAD with 501 explains the log: the
upload succeeds and the call after it fails. rclone's v1.61.0 changelog has the matching change: "Ignore
versionIDs from uploads unless using `--s3-versions` or `--s3-versions-at`". The test in §4.1 must
reproduce the failure before the fix is accepted.

## 2. Goals and non-goals

**Goal:** a night in which every bucket copies and checks cleanly ends green, with a marker the job has
read back from R2.

**Not in scope:**

- alerting on a failed scheduled run (stays open in #143);
- the follow-ups in #45 and the consistency question in #119;
- upgrading rclone. The size-only gate matches 1.60's output, and the job refuses other versions.

## 3. Design

### 3.1 No HEAD after an R2 upload

Add to the "Copy and check every bucket" step's `env`:

```yaml
RCLONE_CONFIG_R2_NO_HEAD: 'true'
```

It applies to the `r2` remote only. In v1.60.1, `no_head` returns before the HEAD whenever the upload's
size is known. That covers both uses here: `rclone copy` knows each object's size, and `rclone rcat`
buffers input below `--streaming-upload-cutoff` (100 KiB by default) and uploads it with a known size. The
marker is a run ID, far below that.

What is lost: rclone no longer reads an object back immediately after uploading it. What still verifies
the copy:

- for a single-part upload, rclone takes the ETag from the PUT response as the object's MD5 and compares
  it with the source;
- the job's `rclone check --checksum --one-way` for each bucket;
- the job's own comparison of `rclone md5sum` output from both sides, which also refuses a missing MD5.

The last two read R2 again and are unchanged. The marker has neither of them, hence §3.2.

A comment beside the setting states the reason and that it can go when the rclone pin moves to 1.61 or
later.

### 3.2 Read the marker back

After `rclone rcat` writes `complete/<today>`, the job reads the object with `rclone cat` and requires its
content to equal `GITHUB_RUN_ID`. Only then does it print `Marked complete: ...`. Otherwise it prints an
`::error::` line naming `complete/<today>` and exits 1.

- `GITHUB_RUN_ID` must be non-empty before the marker is written; the job fails if it is not. An empty ID
  would let a missing marker, which can read as empty, compare equal.
- A failed `rcat` or a failed `cat` fails the job, as `set -euo pipefail` does today.
- The job still deletes nothing, so it does not remove a marker it could not confirm.

### 3.3 A failed marker step can leave a marker

If the marker was stored but its write or read-back failed, the run is red and `complete/<today>` may
exist. A later run on the same UTC day then finds it, copies and checks nothing, and exits 0 with the
existing warning. This is accepted: the marker is written only after every bucket passed, so the prefix it
vouches for is complete. The completeness test in both restore pickers is the marker's name, which holds
in this case too.

This may already apply to 2026-12-27, whose run failed at this step.

### 3.4 Runbook

`docs/runbooks/storage-backup.md` gains:

- why the R2 remote sets `no_head`, and what verifies the copies instead;
- that the marker is read back, and what a red run at that step means (§3.3).

## 4. Testing

### 4.1 Real rclone 1.60.1 against a fake R2 (run once, by hand)

Run the step's script, taken from the workflow file, with the rclone v1.60.1 release binary. Both remotes
point at a local fake S3 server that returns a version ID on PUT and 501 on any HEAD carrying `versionId`.
No production or R2 credentials are used. The results go in the PR description.

| Case | Expected |
|---|---|
| Setting absent | the 501s of run 52162558441, and the job fails at the marker |
| Setting present | no 501, marker holds the run ID, exit 0 |
| Setting present, earlier dated prefix exists | the `--copy-dest` path also passes, exit 0 |

If the first case does not fail this way, the cause in §1 is wrong and this design returns to review.

### 4.2 Committed test

A `*.test.mjs` run by `npm test` extracts the step's script from the workflow file and runs it with a stub
`rclone` on `PATH`. It needs no network and no rclone install. It asserts:

- a clean run exits 0, prints `Marked complete`, and the marker holds the run ID;
- a marker that reads back empty, or with other content, exits non-zero without `Marked complete`;
- a failing `rcat` and a failing `cat` each exit non-zero without `Marked complete`;
- an empty `GITHUB_RUN_ID` exits non-zero and writes no marker;
- a bucket whose copy fails writes no marker;
- the step's `env` sets `RCLONE_CONFIG_R2_NO_HEAD` to `'true'`.

### 4.3 Production proof, after merge

A run on `main`, on a UTC date with no marker yet, must end green with no 501 in its log, a passing check
for each bucket, and the `Marked complete` line. A same-day run after a marker exists proves nothing.
Until that run is read, #143's second item stays unchecked.

## 5. Rollout and rollback

Merging is the deployment: the next run uses the new file. There is no migration and no new secret.
Reverting the PR restores today's behaviour, in which copies succeed and the run fails at the marker.
