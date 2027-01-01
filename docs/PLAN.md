# VOLT v2.0 implementation plan

Follow [SPEC](SPEC.md), [SCHEMA](SCHEMA.md) and [DECISIONS](DECISIONS.md). Work one milestone per session, in order. Each checkbox describes future work. Record a failing regression first, make it pass, then refactor. Record commands, results and remaining risks before checking a gate. Paths describe existing touchpoints unless marked new. Shortened paths are relative to the named workspace source directory or the preceding file’s directory.

## M1 — Engineering baseline and PostgreSQL migration

- [x] **TDD first.** Extend `server/src/__tests__/db-repositories.test.ts`, `server-foundation.test.ts` and `api-sse.test.ts` for repeatable migration, transaction rollback, restart persistence, invalid PDF, exactly 10 MB and one byte over. Verify both invoice and PO file retrieval.
- [x] Fix `server/tsconfig.build.json` to exclude tests from production emission while retaining typechecking and Vitest discovery. Inspect build output and repository hygiene. Keep secrets, generated outputs and local databases out of version control. Leave unrelated local files alone.
- [x] Replace `better-sqlite3` with async `pg` in the server workspace. Update `server/src/config/env.ts`, `db/connection.ts`, `db/migrations.ts`, `db/health.ts`, repositories, seed helpers, callers and shutdown handling. Remove SQLite WAL assumptions from the shared health contract.
- [x] Start fresh PostgreSQL with no import. Retain SQLite separately. Use owner UUIDs and composite keys from the outset with a fixed development/test owner before M3. Defer user FKs to M3. Do not expose this intermediate build publicly.
- [x] Add `uploaded_files` and its repository. Replace filesystem paths in `services/intake-files.ts`, run creation, PO extraction, downloads and shared records. Confirm durable bytes survive restart. Validate the entire batch before enqueueing.
- [x] Give each test worker an isolated PostgreSQL schema in a dedicated test database. Use explicit fixtures and teardown. Port SQLite-specific assertions across the 21 baseline test files without skipping coverage.
- [x] **Gate.** All 21 baseline suites green with PostgreSQL for database-backed tests, plus new regressions. Verify clean production build output and pass `npm run check`.

**Verification on 2027-01-01** — Node 24.19.0, PostgreSQL 18, Vitest 5.1.2.

- Four initial M1 regressions failed against the previous implementation. The focused tests passed after migration. A separate clock regression reproduced a stage ending before it started and passed after the runner fix.
- `npm run check` passed typecheck, lint, 21 test files with 136 passing cases, and the shared, server and client builds. A clean `server/dist` contained no `__tests__`, `*.test.js` or test source maps. `git diff --check` passed.
- Used a dedicated local `TEST_DATABASE_URL` with a new schema per fixture and four concurrent workers. Verified fallback with a test-named `DATABASE_URL`. No test schemas remained. Compiled startup applied one migration on first boot and zero on restart. Both health checks returned HTTP 200. The unavailable-pool test returned 503.
- Verified rollback, rejected invalid batches, exact 10,485,760-byte acceptance and one-byte-over rejection for invoices and POs, and byte-for-byte retrieval of both after restart. No SQLite data was imported.
- Keep M1 private. Balances still derive from runs and reruns still replace stage logs. M2 owns ledger postings, linked attempts, financial locking and scaled quantities. M3 replaces the fixed owner.

## M2 — Financial integrity and append-only ledger

- [ ] **TDD first.** Extend `rules-engine.test.ts`, `po-money.test.ts`, `phase3-concurrency-batch.test.ts` and `pipeline-orchestration.test.ts` under `server/src/__tests__`. Test four-place decimals, repeated allocations, half-cent rounding, exact caps and one unit over.
- [ ] Race two independent PostgreSQL clients against one remaining balance and against duplicate invoices on different POs. Bypass queue serialization in tests. Assert only the eligible posting survives and unrelated owners progress independently.
- [ ] Update `shared/src/entities.ts`, `invoice.ts`, `pipeline.ts`, seed records, fixtures and consumers for e4 quantities and prices. Reuse `server/src/services/po-money.ts` parsing and replace floating-point financial operations in `rules/line-items-vs-po.ts` and `rules/po-rules.ts`.
- [ ] Add ledger and attempt migrations and a ledger repository. Replace run-derived balances in `db/purchase-orders.repo.ts` and destructive reruns in `db/runs.repo.ts`. Until M3, use a transaction-scoped PostgreSQL advisory lock per transitional owner before PO row locks.
- [ ] In `server/src/pipeline/runner.ts`, decision stage and `pipeline/recovery.ts`, apply SCHEMA locking, final validation and atomic posting before explanation. Publish only committed outcomes. Preserve logs and link attempts.
- [ ] **Gate.** Prove failed reruns preserve balances, successful replacements reverse once, replay cannot repost and explanation timeout or restart cannot undo approval. Pass `npm run check`.

## M3 — Authentication, persistent sessions and isolation

- [ ] **TDD first.** Expand `security-hardening.test.ts`, `runs-query-export.test.ts` and `api-sse.test.ts`. Use two accounts with identical business IDs and PDF digests. Test forged ownership, foreign IDs, aggregate leaks, cache separation, export, settings, files, SSE replay and live events.
- [ ] Add users, sessions, owner FKs and reviewer/actor references. Recreate disposable test data under real test identities. Remove fixed owner handling and switch to the SCHEMA owner row lock. Never attach transitional data to real signups.
- [ ] Replace `AdminSessionStore` and shared-secret checks in `server/src/middleware/auth.ts`, `routes/auth.ts` and `app.ts`. Add signup, email/password login, session lookup, logout, cookie rotation and CSRF checks. Update `shared/src/api.ts` and keep the client compiling with the changed contract.
- [ ] Thread identity through all repositories, routes, queued jobs, recovery, event bus and downloads. Disable global seed/reset access. Restrict samples until M5. Update `middleware/rate-limit.ts` and Gemini service entry points to meter live calls per user.
- [ ] **Gate.** Test case-insensitive email collisions, empty signup, expiry, restart, logout, stream revocation and independent quotas. Verify isolation on every protected surface and pass `npm run check`.

## M4 — Human review and backend polish

- [ ] **TDD first.** Add review integration tests for invalid notes, non-flagged runs, changed PO constraints, missing PO, foreign reviewers, dual approvals, approval versus rejection and review versus rerun. Check both original recommendation and net balances.
- [ ] Add `POST /api/runs/:id/review` and shared validation. Reuse the decision transaction for approval checks. Store the reviewer, outcome, note and timestamp once. Reject stale state without partial effects.
- [ ] Decompose `server/src/routes/runs.ts` into intake, query/export, events/files and action handlers with shared authorization. Add `GET /api/runs/batch-status?ids=...` before dynamic routes. Test bounds, mixed ownership and terminal statuses.
- [ ] Extend `server/src/routes/reference.ts` and shared DTOs for financial stats, onboarding, PO ledger detail, safe PO deletion and owner-authorized source PDFs. Test reversals, open exposure and pending review counts.
- [ ] **Gate.** Verify all previous API, CSV and SSE contracts plus new concurrency tests. Pass `npm run check`.

## M5 — Public experience, isolated demo and dashboard

- [ ] **TDD first.** Test empty real accounts, two independent demos, reset during processing, 24-hour expiry, cleanup after restart, missing fixture behavior and zero live model calls. Use fake timers and `DEMO_STAGE_DELAY_MS=0` for normal tests.
- [ ] Extend `server/src/routes/auth.ts`, `routes/demo.ts`, `db/seed.ts` and `config/env.ts` for demo creation, replacement and cleanup. Use bundled synthetic references and invoice fixtures. Pace live stage events at 500 ms by default.
- [ ] Refactor `client/src/App.tsx` and `client/src/lib/api.ts`. Introduce new `AuthProvider`, `ProtectedRoute` and public landing, login and signup pages. Retire the lock screen and redirect `/reference` to `/vendors`. Update `components/layout/AppShell.tsx` navigation and demo controls.
- [ ] Move `DashboardPage.tsx` to `/dashboard` routing. Render KPIs or the three onboarding steps. Update `UploadPage.tsx` to replace 100-run history polling with active batch IDs. Test cancellation on completion, logout, user switch and unmount.
- [ ] Update `HistoryPage.tsx`, `RunDetailPage.tsx`, `VendorsPage.tsx` and `PurchaseOrdersPage.tsx` under `client/src/pages` for attempt navigation, review panel, PDFs, ledger and balances. Show both automated and reviewed outcomes.
- [ ] **Gate.** Verify all browser routes, demo-only controls, deterministic staged SSE without a Gemini key and real-account isolation. Pass `npm run check`.

## M6 — Playwright, CI, deployment and documentation

- [ ] Add Playwright configuration, test directory and root `npm run test:e2e` script. Use an isolated PostgreSQL database, fixture-backed provider responses in tests and no production credentials. Cover five journeys.
  1. Launch demo, choose a sample, observe SSE, inspect results and reset.
  2. Sign up empty, follow onboarding, create a vendor and register a PO.
  3. Upload a PDF, inspect the decision and preview, verify CSV export.
  4. Process a batch, approve a flagged run with a note and verify ledger balances.
  5. Exercise two isolated accounts, attempt foreign resource access, reload a persistent session and log out.
- [ ] Add a new GitHub Actions workflow under `.github/workflows` using Node 24, native PostgreSQL on the runner, `npm ci && npm run check`, Playwright browser setup and `npm run test:e2e`. Fail CI on either gate.
- [ ] Update `render.yaml` for native Render Free, secret Neon `DATABASE_URL` and demo delay. Remove SQLite, upload-directory and admin password/reset flags. Keep `/api/health`, native build/start commands and production proxy handling.
- [ ] Refresh `README.md` with local PostgreSQL setup, environment variables, migration behavior, scripts, onboarding, demo limitations, architecture and deployment troubleshooting.
- [ ] **Gate.** Pass `npm run check` and `npm run test:e2e` locally and in CI. Smoke-test health, SPA deep links, no-key demo, SSE, secure sessions and PDF persistence after restart on Render. Check sanitized logs for failed migrations, repeated postings and cleanup failures before release.
