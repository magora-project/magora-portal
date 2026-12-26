# Server RPC helpers accept an empty reply — design

- **Date:** 2026-12-22
- **Status:** draft. The design David approved in the 2026-12-22 session, written up for review.
- **Lane:** Specced. Depth `subtle-correctness`: every path under `api/` is, by
  `scripts/ci/label-gate.mjs`, so local review needs `correctness` and `completeness` records and the
  PR needs CodeRabbit, the Codex GitHub App and Gemini.

This document specifies; it implements nothing.

## 1. Why

Two server helpers call Supabase functions through PostgREST and end with `return res.json()` on
every successful response:

- `sbRpc` in `api/insight-batch.js` (calls `claim_node_insights`, `set_node_detection_insight`)
- `sbRpc` in `api/_pulse/db.js` (calls `upsert_pulse`, `set_pulse_narrative`)

In production, `set_node_detection_insight` and `set_pulse_narrative` return `void`
(`pg_get_function_result`, read 2026-12-22). For a `void` function PostgREST replies with an empty
body, so `res.json()` throws `Unexpected end of JSON input` after the write has already happened.

Effects:

1. **The nightly insight batch fails.** `/api/insight-batch` returned 500 with
   `insight-batch error: Unexpected end of JSON input` at 08:00Z on both 2026-12-21 and 2026-12-22
   (Vercel production logs; nothing older was readable). Phase 1 writes the first insight of a
   finished batch, then throws, so phase 2 (claim new detections, submit a new batch) never runs.
   Each night therefore writes at most one insight, and new detections get none.
2. **The on-demand narrative logs a false failure.** `api/narrative-ondemand.js` catches the throw
   from `set_pulse_narrative` and logs `set_pulse_narrative failed:`, although the narrative was
   stored. The response to the user is unaffected.

`api/_report/db.js` already handles its `void` call with `res.text()`; the other helpers
(`api/_node_status/db.js`, `api/range-allowlist-build.js`) call functions that return a value and are
out of scope.

## 2. Change

In both helpers, after the existing `if (!res.ok) throw ...`, replace `return res.json()` with:
read the body as text; if it is the empty string, return `null`; otherwise return `JSON.parse` of it.

- Functions that return a value behave as before: `claim_node_insights` (`SETOF uuid`) still yields
  an array, `upsert_pulse` (`pulses`) still yields its row.
- The two `void` functions now resolve to `null`. No caller reads their result (checked:
  `api/insight-batch.js` phase 1 and `api/narrative-ondemand.js:67`).
- Errors are unchanged: a non-2xx response still throws with its status and body, and a non-empty
  body that is not JSON still throws.
- No other file, signature or export changes.

## 3. Testing

`npm test` runs every `*.test.mjs`. Mocks use real `Response` objects, so `text()` and `json()`
behave as in production.

1. In `api/service-role-rpc.test.mjs`, for each helper:
   - a 204 with an empty body resolves to `null`;
   - a 200 with an empty body resolves to `null`;
   - a 200 with `[]` resolves to `[]`, and a 200 with a JSON object resolves to that object;
   - a 200 with a non-JSON, non-empty body rejects.
2. In `api/insight-batch.test.mjs`, a handler-level test reproducing the production failure: the
   batch list returns one recent `ended` batch, its results contain one `succeeded` `det_<id>` row,
   `set_node_detection_insight` replies 204 with an empty body, and `claim_node_insights` replies
   `[]`. The handler returns 200 with `drained: 1`, and `claim_node_insights` was called after the
   write. The existing mocks in this file, which give only `json()`, are changed to `Response`
   objects so the new helper can read them.
3. The empty-body tests in item 1 and the handler test in item 2 fail against the current
   `return res.json()`; this is checked during implementation by running them before the fix. The
   valid-JSON and non-JSON tests in item 1 guard behaviour that must not change, so they pass both
   before and after.

## 4. Verification after deploy

The next scheduled `/api/insight-batch` run (08:00Z daily, `vercel.json`) returns 200 in the Vercel
production logs.

## 5. Out of scope

- A shared RPC helper for all `rest/v1/rpc` callers.
- Back-filling insights for detections missed while the batch was failing. Once phase 2 runs again,
  `claim_node_insights` claims only detections from the last 2 days
  (`20261106_claim_node_insights_skip_quarantined.sql`), so older ones keep no batch insight. How
  long the batch has failed is unknown (logs reach back about 30 hours); whether to back-fill is a
  separate decision.
