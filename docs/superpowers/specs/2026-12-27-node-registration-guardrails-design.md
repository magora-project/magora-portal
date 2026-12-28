# Node registration guard rails — design

- **Date:** 2026-12-27
- **Status:** draft. David chose "no approval, with guard rails" over approving each node, and approved
  this design in the 2026-12-27 session. Items marked **(added)** were found while writing it up.
- **Lane / depth:** `specced`, `subtle-correctness` (a migration, an `api/` auth path, access rules).
- **Source:** published advisory GHSA-g63r-w4q6-7qhm, entry P15.
- **Read from:** `origin/main` fcb4d10. Nothing was sent to production, and no production data was read.

This document specifies; it implements nothing.

## 1. Why

Any signed-in account can call `api/register-node.js`, which calls the `provision-node` Edge Function
and gets back working node credentials. The node's plausible detections then reach the public feed and
the map with no review. Today's only limit, 5 nodes per account per 7 days:

- lets the request through when its read fails (`recentNodeCount` returns `null`);
- counts before it inserts, so simultaneous requests all pass;
- can be sidestepped **(added)**: a node's own credentials are a valid user session, so a node can
  register 5 more nodes under its own id, and each of those 5 more;
- has no total across accounts, and signing up is free.

There is also no way to take a bad node out of public view. `nodes.is_active = false` means "stopped
listening": the map, the node page and the feed keep showing its record on purpose. The advisory
suggested using it for review, but that would hide nothing.

**Accepted risk.** False recordings can be public until David or Noah hides the node. This design limits
how many nodes can do that and makes hiding quick. It does not close P15 completely, and the advisory
update must say so.

## 2. Who reads node data

RLS gives `anon` and `authenticated` a public read on `nodes`, `detections`, `aci_logs`, `node_habitat`,
`pulses`, `pulse_narratives`, `node_reports` and `node_status_events`.

- **The website** reads those tables with the public key or the visitor's session.
- **Server endpoints** read them with the public key too: `api/_pulse/db.js`, `api/_report/db.js`,
  `api/_node_status/db.js`, `api/insight.js`, `api/report-page.js` and `api/og-report.js`. So do the
  report, pulse and node-status crons.
- **These bypass RLS:** `occurrences_view` (runs as its owner), `public_journal_followers` (likewise),
  `claim_node_insights` (SECURITY DEFINER), the follower-count functions, `set_node_banner`, and the
  service-role reads in `api/range-allowlist-build.js` and `api/rotate-node-credentials.js`.

A rule in RLS therefore covers the website, the endpoints and the crons without a filter in each one.

## 3. Design

### 3.1 `hidden_nodes`

`public.hidden_nodes`: `node_id uuid` (primary key, references `nodes(id)` on delete cascade),
`reason text not null`, `hidden_at timestamptz not null default now()`.

RLS is on with no policy, and all privileges are revoked from `public`, `anon` and `authenticated`.
Supabase grants new tables to those roles by default, so the revoke must be explicit.

It is a separate table, not a column on `nodes`, because pages read `nodes` with `select *` and would
publish the reason.

### 3.2 Read rules

`public.hidden_node_ids()` returns `uuid[]`: every hidden id, or an empty array. It is `stable`,
SECURITY DEFINER with a fixed `search_path`, and executable by `anon`, `authenticated` and
`service_role`. The policies need it because clients cannot read `hidden_nodes`.

Each table below gets one **restrictive** SELECT policy for `anon` and `authenticated`. Restrictive
policies are ANDed with the existing ones, so this holds even if production has a permissive policy that
the repo does not show.

| Table | Visible when |
|---|---|
| `nodes` | `id` is not a hidden id |
| `detections`, `aci_logs`, `node_habitat`, `pulses`, `node_reports`, `node_status_events` | `node_id` is not a hidden id |
| `pulse_narratives` | its pulse is visible to the caller |

The policies call the function inside a scalar subquery, so Postgres evaluates it once per query and not
once per row.

On `detections` and `aci_logs` the condition is wrapped in `coalesce(..., false)` (amended 2026-12-27,
approved by David). It hides the same rows, and a row whose condition has no answer stays hidden.
Without it, Postgres guesses that almost no rows pass when there are only a few nodes, and picks a sort
that made a long report's page read take about 60 ms instead of 22 ms, even with nothing hidden.

The steward does not see a hidden node either, and neither does the node itself.

### 3.3 Paths that bypass RLS

- `occurrences_view` is set to `security_invoker = true`, so the caller's own read rules apply.
- `public_journal_followers` leaves out hidden nodes.
- `claim_node_insights` skips hidden nodes, so no model call is paid for them. The rest of its body stays
  as in `20261106`. That migration's grant to `anon` and `authenticated` must **not** be copied:
  `20261221_function_execute_grants` made the function service_role only.

- `set_node_banner` returns the whole `nodes` row to the steward, so for a hidden node it raises the
  same `node not found` error as for an unknown id. The rest of its body and its grants are unchanged.

Left as they are:

- The follower counts return a number to someone who already has the node's id.
- `range-allowlist-build` may keep building the species list for the node's area.
- `rotate-node-credentials` is for operators.

### 3.4 Uploads

`detections` and `aci_logs` each get a restrictive INSERT policy for `anon` and `authenticated`:
`node_id` is not a hidden id. Existing rows stay. The node can still sign in, but it cannot add records.

### 3.5 Hiding and unhiding

- `hide_node(p_node_id uuid, p_reason text)` returns the node's name, so the operator can see what was
  hidden. It raises an error if the node does not exist or the reason is blank. Hiding a hidden node
  keeps the first reason and time and still succeeds.
- `unhide_node(p_node_id uuid)` returns the name, and raises an error if the node is not hidden.

Both are revoked from `public`, `anon` and `authenticated`, and granted to `service_role`. David or Noah
runs them in the Supabase SQL editor. There is no endpoint and no admin page.

Unhiding restores everything recorded before the hide. Uploads refused while hidden are not recovered by
this system.

### 3.6 Registration limits

Three functions, all service_role only:

- `node_registration_refusal(p_owner_id uuid)` returns `null`, or the first code that applies:

  | Code | When |
  |---|---|
  | `node_identity` **(added)** | the owner id is itself a node's id |
  | `account_hidden_node` | the account owns a hidden node |
  | `account_limit` | the account registered 5 or more nodes in the last 7 days, hidden or not |
  | `daily_limit` | 20 or more nodes that are not hidden were registered in the last 24 hours, by anyone |

- `register_node(...)` takes the node's fields. It takes one transaction-level advisory lock, calls
  `node_registration_refusal`, and inserts the row only if that returned `null`. It returns the code, or
  `null` on success. The lock makes simultaneous registrations take turns, so neither limit can be
  overrun. Under the lock it also raises an error if no auth user has the new node's id.
- `cancel_node_registration(p_node_id uuid)` takes the same lock and deletes that `nodes` row if it was
  created in the last hour. It succeeds when there is no such row.

The limits live in this function and not in a trigger on `nodes`. A staging refresh and an operator's
manual insert are then not blocked, and an operator can still add a node when the daily limit is used up.

Hidden nodes do not count towards the 20, so hiding spam frees places for real builders.

**`provision-node`** then:

1. calls `node_registration_refusal` before creating the auth user, so a refused request normally
   creates nothing;
2. creates the auth user and calls `register_node` instead of inserting the row;
3. on a refusal at that point, deletes the auth user;
4. on an error at that point, deletes the auth user and then calls `cancel_node_registration`. An error
   can mean the row was saved and only the answer was lost, and `nodes.id` has no foreign key to
   `auth.users`, so deleting the auth user alone would leave a public node that nobody can use. In this
   order, a `register_node` that finished is undone, and one that runs late finds no auth user and
   fails;
5. logs the node id if either cleanup step fails, so an operator can finish it by hand;
6. answers a refusal with `{ error, code }`: 429 for the two limits, 403 for the other two. An unknown
   code is treated as an error;
7. answers 500 if any call fails. No node remains unless a cleanup step also failed, which is logged;
8. treats a call with no answer after 10 seconds as failed. Without that, a lost answer would hold the
   function until the platform stopped it, with no cleanup and no log. If the platform stops it partway,
   cleanup still cannot run.

   The limit does not cancel the call, so a `register_node` that timed out may still be running. Step 4
   reconciles it, because `register_node` checks for the auth user only after taking the lock that
   `cancel_node_registration` also takes:
   - it already holds the lock: the cancel waits for it to finish, then deletes its row;
   - it gets the lock after the cancel: the auth user is gone, so it raises and inserts nothing;
   - the cancel or the auth user's deletion itself fails or gives no answer in time: a node may remain, and
     the log has its id (steps 5 and 7).

`api/register-node.js` passes the refusal through. If `provision-node` gives no usable answer, it answers
502 with a readable message and logs the account id, because a node may exist. That covers a failed
request, no complete answer within 60 seconds (longer than the five calls `provision-node` may make), and
a success without a node id.

It keeps its old count of 5 nodes in 7 days (`recentNodeCount`) until the new `provision-node` is live,
and a follow-up PR then removes it. Every preview deployment calls the production `provision-node`, so an
endpoint without the count would have no limit from the first push of this PR until step 4 of §5.

The wizard already shows `error`. Messages:

| Code | Message |
|---|---|
| `account_limit` | Registration limit reached (5 nodes in 7 days). Get in touch if you're building more. |
| `daily_limit` | Magora has reached its limit for new nodes today. Please try again tomorrow. |
| `account_hidden_node`, `node_identity` | This account can't register nodes. Get in touch with Magora. |

### 3.7 Input checks

`api/register-node.js` answers 400 and names the field, before calling `provision-node`, unless:

- `name` is a string of 1 to 60 characters after trimming, with no control characters, line or paragraph
  separators, text-direction control characters, or unpaired surrogates. The trimmed name is stored.
- `lat` and `lon` are finite JSON numbers within ±90 and ±180.
- `hardware_type` and `habitat_type` are values the wizard offers. The two lists move to one shared
  module that the wizard and the endpoint both import.
- `elevation_unit` is `ft`, `m` or absent.
- `elevation_m` is absent, `null`, or a finite number from -1,500 to 30,000 for feet (the default unit)
  or -500 to 9,000 for metres.
- `species_whitelist` is absent, `null`, or an array of at most 2,000 strings of 1 to 100 characters,
  none holding a NUL or an unpaired surrogate, which the database cannot store.

`provision-node` keeps its own required-field check. It is reachable only with the provision secret.

### 3.8 Alert

After a successful registration, `api/register-node.js` posts one message through `postOperatorAlert` in
`api/_node_status/notify.js`. It holds the node's name, coordinates, page link, the account id, and:

`select public.hide_node('<node id>', 'reason');`

- It never contains the node's email or password, or the account's email.
- `&`, `<` and `>` in the name are escaped, so a name cannot mention a channel or forge a link. Its
  backticks become apostrophes, so it cannot show as code beside the command, and the message says the
  registrant chose it. The command contains no text the registrant chose. The node-status alert treats
  names the same way.
- `postOperatorAlert` gets a 3-second timeout. The endpoint waits for it, because work left running after
  the response may be cut off.
- A failed, slow or unconfigured webhook does not fail the registration. The endpoint logs the node id
  and that no alert was sent, without the webhook's address.

## 4. What this does not do

- It does not stop someone creating many accounts. The daily limit bounds the result.
- Someone can use up the daily limit on purpose and block real builders for a day. Hiding those nodes
  frees the places. A CAPTCHA is the next step if this happens.
- It does not cap how much one node uploads (P19), or change how the provision secret works (P16).
- If the connection drops after `provision-node` answers, the node exists but its steward never saw the
  credentials, as today. An operator can issue new ones with `rotate-node-credentials`.
- Hiding does not recall share images already cached elsewhere, a banner photo opened by its direct
  storage link, or species that a fake node's detections added to `species`.
- `hidden_node_ids()` tells anyone who calls it which ids are hidden. It gives ids only, no names or
  reasons.
- The nightly report cron no longer lists a hidden node, not even as skipped. After an unhide, the
  node-status check may report the gap as an offline period.
- Two rare reads stay slower than the bar in §6 (accepted by David, 2026-12-27; local figures for 500,000
  detections):
  - opening a hidden node's page by its direct link: detections take 42-51 ms and `aci_logs` 17-22 ms,
    from under 1 ms, to find nothing;
  - the map feed after hiding a node that flooded it: about 0.1 ms for each 1,000 hidden rows newer than
    the 50th visible one, so about 19 ms for 200,000. It fades as visible rows arrive.

## 5. Rollout

Each production step needs David's or Noah's explicit approval.

1. The PR is green at its final head.
2. Capture production's current definitions of `occurrences_view`, `public_journal_followers`,
   `claim_node_insights`, `set_node_banner`, and the policies on the eight tables. Stop if they differ from the repo.
3. Apply the migration. It hides nothing by itself, and the old code keeps working with it.
4. Deploy `provision-node`, with JWT verification still off. It works with the old endpoint. This comes
   before the merge, because the new endpoint without it would have only the old, weaker limit. Until this
   step, hiding a node does not stop its account from registering, and frees a place in the old count.
5. Merge, which deploys the endpoint and the wizard. A follow-up PR then removes `recentNodeCount`.
6. Confirm that `SLACK_WEBHOOK_URL` is set in Production, by name only. An old project note says it was
   not. Without it nobody is told about new nodes, so set it before calling this work done.
7. Update advisory entry P15 with the accepted risk in §1.

**Rollback** runs in reverse: endpoint, then `provision-node`, then the database. The database rollback
refuses to run while any node is hidden, because dropping the rules would publish that node again. If the
follow-up PR has merged, revert it first, so that the endpoint has its count again.

## 6. Tests

**Database, on the local stack (`npm run test:db`):**

1. With one hidden and one visible node, `anon`, a signed-in stranger, the steward and the node each read
   the eight tables, `occurrences_view` and `public_journal_followers`. They get the visible node's rows
   and none of the hidden node's.
2. After `unhide_node`, every row from before the hide is readable again.
3. A hidden node's insert into `detections` and `aci_logs` is refused; a visible node's succeeds.
4. `claim_node_insights` skips the hidden node, and `anon` and `authenticated` still cannot execute it.
5. `anon` and `authenticated` cannot read or write `hidden_nodes`, or execute `hide_node`, `unhide_node`,
   `node_registration_refusal`, `register_node` or `cancel_node_registration`. The steward's
   `set_node_banner` call on a hidden node is refused and returns no row.
6. Each refusal code, at and just below its limit. A hidden node does not count towards the daily limit.
7. Two connections registering at the same moment with one place left: exactly one succeeds. This runs
   for the account limit and for the daily limit.
8. After `register_node` commits, deleting the auth user and calling `cancel_node_registration` leaves no
   `nodes` row. With the auth user already deleted, `register_node` fails and inserts nothing. A node
   older than an hour is not deleted.
9. The rollback refuses while a node is hidden, and otherwise restores the previous definitions.
10. A check that lists every table in `public` with a foreign key to `nodes`, and fails on one that has
   neither a hide policy nor a listed reason. A future table then cannot leak silently.

**Endpoint and function:** each input check at its edges; each refusal's status and message; a failed
refusal check creates no auth user; a refused `register_node` deletes the auth user; a `register_node`
whose answer is lost triggers both cleanup steps in order; a failed cleanup is logged; the alert's contents, escaping, timeout and failure; no credentials in the alert or the logs.

**Speed:** on the local stack with 500,000 detections and 10 hidden nodes, compare the feed query, the
node page queries and the map's node query before and after, using `EXPLAIN (ANALYZE)` as `anon`. Pass
when each keeps its index use, evaluates `hidden_node_ids()` once, and adds at most 10 ms to the median.
If one fails, stop and revisit §3.2.

Do the same for a report's page read, 100,000 rows into one node's detections, with 3 unevenly sized
nodes and nothing hidden. That is the shape on which the plan changed (§3.2). The two rare reads in §4 are
not held to the bar.

## 7. Open questions

- **How a Pi reacts to refused uploads.** Settled: its software logs the refusal and drops the record, so
  nothing grows on the device (`magora-acoustic-biodiversity` 24503ae, `firmware/detect.py`).
- **The limits, 5 and 20,** are starting values. Changing them takes a migration.
