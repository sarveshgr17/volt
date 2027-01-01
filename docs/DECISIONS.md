# VOLT architecture decision records

These accepted decisions govern the v2.0 target. Implementation status lives in [PLAN](PLAN.md).

## ADR-001 — Upgrade the existing monorepo in place

**Status** — Accepted.

**Context.** VOLT already has shared validation, an eight-stage pipeline, deterministic rules, a React SPA and 21 baseline test files. A rewrite would require rediscovering behavior already covered by those tests.

**Decision.** Keep the npm workspaces, Node 24 LTS, strict TypeScript 6, React 19, Express 5, Tailwind 4, Vite 8 and Vitest 5. Evolve contracts and consumers together.

**Alternatives considered.** A greenfield rewrite or splitting the workspaces into independent services increases migration and integration effort.

**Consequences and enforcement.** Keep changes incremental, preserve regression coverage and pass the repository verification gate in every [milestone](PLAN.md). Follow the [architecture baseline](SPEC.md#architecture-and-current-baseline).

## ADR-002 — Native Render and Neon PostgreSQL

**Status** — Accepted.

**Context.** The current deployment points SQLite at Render's ephemeral filesystem. Concurrent financial decisions need durable state and row locking across database connections.

**Decision.** Run Express and the built SPA on one native Render Free Web Service. Connect async `pg` to Neon Free Tier using secret `DATABASE_URL`. Start fresh and retain SQLite separately without importing legacy data.

**Alternatives considered.** Local SQLite loses durability on ephemeral storage. Docker adds packaging work without supplying persistence. A managed multi-service deployment exceeds the zero-cost design.

**Consequences and enforcement.** Account for idle wake-up, database connection limits and asynchronous I/O. M1 tests against PostgreSQL, M2 validates [locking](SCHEMA.md#arithmetic-and-transaction-protocol) and M6 verifies deployment and restart persistence.

## ADR-003 — Durable PDFs in PostgreSQL BYTEA

**Status** — Accepted.

**Context.** Invoice reruns, audit previews and PO verification need the original bytes after service restarts.

**Decision.** Persist validated invoice and PO PDFs in [uploaded_files](SCHEMA.md#uploaded_files) with owner, MIME, byte count and SHA-256. Enforce a 10 MB maximum (10,485,760 bytes) in intake and database checks.

**Alternatives considered.** Temporary files cannot serve as durable records. External object storage adds a second authorization and lifecycle boundary.

**Consequences and enforcement.** PDFs consume database capacity. Keep bytes out of list queries, bound multipart handling and reuse a file across attempts. M1 tests the size boundary and restart retrieval. M3 tests foreign downloads. M5 removes expired demo files.

## ADR-004 — Append-only PO billing ledger

**Status** — Accepted.

**Context.** Deriving consumption from mutable run decisions makes destructive reruns erase evidence and allows concurrent approvals to spend the same balance.

**Decision.** Record postings and explicit linked reversals in [ledger_entries](SCHEMA.md#ledger_entries). Serialize duplicate checks by owner, lock affected POs with `SELECT ... FOR UPDATE` and commit the decision and ledger changes before explanation. Use cents and e4 integers. Preserve original recommendations and every attempt.

**Alternatives considered.** Rewriting a running balance obscures corrections. A process-local queue alone cannot enforce database consistency across independent writers.

**Consequences and enforcement.** Calculate balances from signed effects. Short transactions trade per-owner write throughput for consistent decisions. Enforce unique posting and reversal keys. M2 races independent clients and tests crash recovery. M4 applies the same constraints to human approvals.

## ADR-005 — Isolated deterministic demos and empty real accounts

**Status** — Accepted.

**Context.** Recruiters need an immediate, repeatable demonstration. Real users need trustworthy balances based solely on their own records.

**Decision.** Start real accounts with no business data and a checklist to add a vendor, create a PO and upload an invoice. Offer a subtle demo link. Create a temporary owner and session for each demo with synthetic vendors, test POs and sample fixtures. Use deterministic extraction and explanation with the real rule engine. Set `DEMO_STAGE_DELAY_MS` to 500 by default and 0 in tests. Limit reset to the caller's demo and expire access after 24 hours.

**Alternatives considered.** Shared demos allow visitors to interfere with each other. Seeding real accounts contaminates reports. Live Gemini calls introduce quota and availability dependencies into the demo.

**Consequences and enforcement.** Maintain fixture compatibility and implement automatic cleanup after idle periods. M3 establishes ownership, M5 tests the [demo lifecycle](SPEC.md#demo-lifecycle) and M6 verifies the recruiter journey without a Gemini key.
