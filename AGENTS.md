# Agent instructions

This repository follows the Trigenys RAIDER engineering standard.

Changes must remain reusable, configuration-driven, provider-agnostic where practical, idempotent when remote or durable state is reconciled, non-regressive, least-privilege, testable and adoptable by existing consumers.

Before risky changes, review `docs/engineering/lessons-learned.md`. Significant failures or near misses require a root-cause note and a proportionate prevention mechanism.

Keep transport, persistence and provider adapters behind explicit boundaries so the domain core (`src/core`) stays pure and testable without infrastructure.

Service rules:

- Every write goes through one atomic D1 `batch()` that includes the idempotency record; a replay writes nothing.
- The journals (`movements`, `expenses`, `debt_entries`) are append-only and are the source of truth (enforced by guard triggers). Balances are read from projection tables maintained only by `AFTER INSERT` triggers in the same transaction (ADR-0001); application code never writes them. A cancellation is an inverse movement.
- Amounts are integer XAF, dates ISO 8601, business day in `Africa/Douala`.
- Never log a secret or a full phone number (mask: `+2376••••12`).
- No deployment, no real secret and no remote resource creation without the owner's explicit agreement.
- Verification is local: `npm run check`.
