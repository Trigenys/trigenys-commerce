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
