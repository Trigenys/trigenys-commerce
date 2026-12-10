# Engineering lessons learned

Failure memory for this service (RAIDER). Add an entry for any significant failure or near miss: context, root cause, resolution, prevention, generalized lesson.

## 2026-12 — Test stack: vitest/miniflare replaced by node:test + node:sqlite

- **Context**: the Notify reference uses vitest/miniflare. On the development machine (often < 3 GB free RAM) `npm install` crashed with out-of-memory (exit 134) and the miniflare runtime is heavy.
- **Root cause**: tooling cost out of proportion with a service whose logic is a pure core plus SQL.
- **Resolution**: tests run on `node:test` with native TypeScript (Node 24) and a D1-compatible shim over `node:sqlite` that applies the real `migrations/*.sql`. Real D1 compatibility of the migration was also checked once with `wrangler d1 migrations apply --local`.
- **Prevention**: integration tests exercise the real SQL (unique indexes, atomic batch rollback); `npm run bundle:check` builds the Worker without deploying.
- **Lesson**: keep the domain core free of runtime dependencies so the test runtime can be swapped without touching business code.

## 2026-12 — Idempotency and uniqueness enforced by the database

- **Context**: concurrent duplicates of the same `request_id`, and double cancellation of one movement.
- **Root cause (prevented)**: a read-then-write check alone leaves a race window.
- **Resolution**: the idempotency row is the first statement of the atomic batch; a unique violation on it is read back and replayed. A unique partial index on `movements.cancels_id` makes double cancellation impossible even under concurrency.
- **Prevention**: integration tests for replay with zero writes, hash mismatch (409), double cancellation and cancel-of-cancel.
- **Lesson**: put the invariant in the schema, use the application check only for a friendly error.

## 2026-12-10 — Cloudflare 1042: Worker-to-Worker fetch on workers.dev answered 404

- **Context**: in production, the qualification account `qa-` was created with `trial_created:false` and no Pro trial existed in Entitlement. Open mode let writes through without any subscription.
- **Root cause**: commerce calls Entitlement, Notify and Charts on their `*.workers.dev` URLs, on the same Cloudflare account. Without the `global_fetch_strictly_public` compatibility flag, Cloudflare does not route these subrequests to the target Worker (error 1042, seen by the caller as 404). Commerce read the 404 as "no subscription", then the trial `POST` failed with 404 too, and the error was swallowed as an outage.
- **Classification**: configuration defect, **repeated** (trigenys-charts hit the same 404 calling storage and added the flag earlier). Not detected by tests: fakes replace the HTTP clients.
- **Resolution** (#9): flag enabled in `wrangler.jsonc` and `wrangler.production.jsonc`; any 4xx from Entitlement other than 429 now refuses with 503 even in open mode, in both `createAccount` and `entitlementOf` (one shared classification). Only network errors, 429 and 5xx keep the open-mode fallback.
- **Prevention**: non-regression tests for 401/403 (refused, nothing written) and 429/5xx (fallback); production qualification checks the trial row in Entitlement, not only the commerce response. Platform-level guard requested from AppFactory (Worker blueprint and checks).
- **Lesson**: a Worker that calls another Worker of the same account needs a service binding or `global_fetch_strictly_public`. An authorization or routing error is never an outage: it must close access, never open it.

## 2026-12-10 — Shared qualification tenant: one session's test changed another session's precondition

- **Context**: the integrated test on tenant `qa-` needed to add the user as manager (10 members max on the Pro trial). Commerce refused it with `403 limit_reached`, with only 9 active members.
- **Root cause**: about 4 minutes earlier, the Entitlement session's own qualification (`extend plan=essentiel`) had turned the `qa-` Pro trial into the Essentiel plan, which allows 3 members. Several sessions shared one test tenant, and none of them announced changes to its state. The precondition the member test relied on was never re-checked.
- **Classification**: coordination defect in the test process, not a code defect. The refusal was correct: commerce applied the members limit from the current entitlement.
- **Resolution**: the user approved restoring the Pro plan on `qa-` only (10 members, charts). There was no extension, no real payment and no notification. No change was made to commerce, and the subscription limit is not bypassed.
- **Prevention**:
  - any change to the state of a shared test tenant (plan, members, activation) goes through the orchestrating session before the test, when it can affect another session;
  - each test checks its preconditions right before it acts (plan, `members_max`, active members) and records them with the result.
- **Lesson**: a shared qualification account is shared mutable state. Its changes are coordinated like a deployment, and every test re-reads its preconditions instead of trusting an earlier baseline.
