# VOLT engineering guide

VOLT (Vendor Operations and Ledger Tracker) processes PDF invoices against vendors and purchase orders.
Upgrade the npm workspaces in place on Node 24 LTS, strict TypeScript 6, React 19, Express 5, Tailwind 4, Vite 8 and Vitest 5.
The v2 deployment uses native Render and Neon PostgreSQL. See [the roadmap](docs/PLAN.md) for migration order.

## Verification commands

Run from the repository root.

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Build shared types and check all workspaces |
| `npm run lint` | Run ESLint |
| `npm run test` | Run Vitest |
| `npm run build` | Build shared, server and client in order |
| `npm run check` | Run typecheck, lint, test and build in order |
| `npm run test:e2e` | Future M6 Playwright gate, currently unavailable |

**No milestone is complete until `npm run check` passes.** Record the results and any additional milestone gates.
Use an isolated test database for integration tests. Never point tests or resets at production.

## Before coding

1. Read [SPEC](docs/SPEC.md), [SCHEMA](docs/SCHEMA.md) and [PLAN](docs/PLAN.md). Root `spec.md` is historical.
2. Select one milestone per session. Keep scope within the specification and consult [DECISIONS](docs/DECISIONS.md).
3. Write failing tests first for money, concurrency, duplicate posting, reruns, auth isolation and human review.
4. Implement the smallest correct change, rerun focused tests, then verify the full gate. Update the milestone checklist with evidence.
5. Never commit secrets, connection strings, session tokens, private PDFs or live customer data.

## Invariants

- Authenticate on the server. Derive `owner_id` from `req.user.id` and scope every read, write, join, job, file, export, cache, setting and SSE subscription.
- Keep real accounts empty. Restrict fixtures, sample selection and reset to isolated demo users.
- Use cents and `quantity_e4` / `unit_price_e4` scaled by `10_000`. Use exact integer arithmetic through aggregation and rounding.
- Gemini extracts and explains. Deterministic code alone recommends a decision.
- On one PostgreSQL client, serialize owner decisions, lock the PO with `SELECT ... FOR UPDATE`, recheck duplicates and cumulative limits, and commit decision and posting before async explanation.
- Keep `ledger_entries` append-only. Correct postings through linked reversals. Preserve prior attempts, stage logs and automated recommendations.
- Revalidate human approvals under the same locks. Persist reviewer, required note and time atomically.
- Centralize session state in `AuthProvider` and route gating in `ProtectedRoute`. Cancel stale requests and streams on identity change.
- Poll only active batch IDs. Stop on completion, logout or unmount. Never poll history to infer batch status.
- Keep shared contracts synchronized across client and server. Store uploaded PDFs in PostgreSQL with a hard 10 MB limit.
