# Server RPC Helpers Accept an Empty Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sbRpc` in `api/insight-batch.js` and `api/_pulse/db.js` resolve to `null` on an empty successful reply instead of throwing, so the nightly insight batch completes.

**Architecture:** In each helper, after the unchanged `if (!res.ok) throw ...`, read the body with `res.text()`; return `null` for `''`, else `JSON.parse(body)`. No shared module (spec §5).

**Tech Stack:** Node ESM, `node:test`, global `fetch`/`Response`.

**Spec:** `docs/superpowers/specs/2026-12-22-rpc-empty-body-design.md`

## Global Constraints

- Depth `subtle-correctness` (every `api/` path, `scripts/ci/label-gate.mjs`).
- Errors unchanged: a non-2xx still throws `rpc <name>: <status> <body>`; a non-empty non-JSON body still throws.
- No other file, signature or export changes.
- Test mocks are real `Response` objects.
- Public text names only the empty-body bug.

## Review Focus

- A 200 whose body is whitespace only (`' '`): not produced by PostgREST; `JSON.parse` throws, same as today. No test needed beyond the non-JSON case.
- `claim_node_insights` returning `[]` must still yield an array so phase 2 stops cleanly: pinned by the `[]` test in Task 1 and the handler test.

---

### Task 1: `api/insight-batch.js` sbRpc and the batch handler

**Files:**
- modify: `api/insight-batch.js` (`sbRpc` only)
- modify: `api/insight-batch.test.mjs`
- modify: `api/service-role-rpc.test.mjs` (the `insight-batch.js sbRpc` cases)
- command: `npm test`

**Interfaces:**
- Produces: `sbRpc(name: string, args: object) -> Promise<any|null>`, `null` for an empty body.

- [ ] **Step 1: Write the failing tests.**
  In `api/service-role-rpc.test.mjs`, add a helper `withReply(body, status)` that stubs `fetch` to return `new Response(body, { status })` (restore `fetch` and env as `withEnv` does), and with env `FULL`:
  - `insight-batch.js sbRpc resolves null on 204 with an empty body`: `assert.equal(await batchRpc('set_node_detection_insight', {}), null)` with `withReply(null, 204)`.
  - `insight-batch.js sbRpc resolves null on 200 with an empty body`: same with `withReply('', 200)`.
  - `insight-batch.js sbRpc parses JSON replies`: `'[]'` → `deepEqual([])`; `'{"a":1}'` → `deepEqual({ a: 1 })`.
  - `insight-batch.js sbRpc rejects a non-JSON body`: `withReply('oops', 200)` → `assert.rejects(...)`.

  In `api/insight-batch.test.mjs`, change every mock reply to a `Response` (`new Response(JSON.stringify(x), { status })`), and add a route table so a test can supply replies. New test `the batch cron drains a finished batch whose write returns no body, then claims`:
  - batch list `?limit=20` → `{ data: [{ id: 'b1', processing_status: 'ended', results_url: 'https://api.anthropic.com/r/b1', created_at: new Date().toISOString() }] }`
  - `https://api.anthropic.com/r/b1` → text `JSON.stringify({ custom_id: 'det_d1', result: { type: 'succeeded', message: { content: [{ text: 'insight' }] } } })`
  - `rpc/set_node_detection_insight` → `new Response(null, { status: 204 })`
  - `rpc/claim_node_insights` → `'[]'`
  - Assert `out.status === 200`, `out.body.drained === 1`, `out.body.submitted === 0`, and the index of the `claim_node_insights` call is greater than that of the `set_node_detection_insight` call, whose body is `{"detection_id":"d1","insight_text":"insight"}`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL on the two empty-body tests and the new handler test (`Unexpected end of JSON input`; handler returns 500). The JSON and non-JSON tests pass.
- [ ] **Step 3: Implement** in `sbRpc` of `api/insight-batch.js`: replace `return res.json()` with `const body = await res.text()` / `return body === '' ? null : JSON.parse(body)`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(api): insight-batch sbRpc accepts an empty reply`.

### Task 2: `api/_pulse/db.js` sbRpc

**Files:**
- modify: `api/_pulse/db.js` (`sbRpc` only)
- modify: `api/service-role-rpc.test.mjs` (the `_pulse/db.js sbRpc` cases)
- command: `npm test`

**Interfaces:**
- Consumes: `withReply(body, status)` from Task 1.
- Produces: `sbRpc(name: string, args: object) -> Promise<any|null>`, `null` for an empty body.

- [ ] **Step 1: Write the failing tests** `_pulse/db.js sbRpc ...`: the four cases of Task 1 Step 1, calling `pulseRpc('set_pulse_narrative', {})` for the empty-body cases and `pulseRpc('upsert_pulse', {})` for the JSON cases.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL on the two empty-body cases only.
- [ ] **Step 3: Implement** the same two-line change as Task 1 Step 3 in `sbRpc` of `api/_pulse/db.js`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(api): pulse sbRpc accepts an empty reply`.

### Task 3 (operator): Verify in production

- [ ] **Step 1:** After merge and the Vercel deploy, the next 08:00Z `/api/insight-batch` run returns 200 in the Vercel production logs (spec §4).
