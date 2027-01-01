# VOLT v2.0 technical specification

**Authoritative target.** This document supersedes [root spec.md](../spec.md), retained for historical context. [SCHEMA](SCHEMA.md) defines persistence, [PLAN](PLAN.md) sequences delivery and [DECISIONS](DECISIONS.md) records the rationale.

VOLT helps an accounts payable user verify USD vendor invoices against purchase orders (POs). A user can trace every recommendation to the source PDF, extracted facts, deterministic checks and resulting PO balance. A recruiter can exercise the same workflow without credentials or a Gemini key.

## Architecture and current baseline

Upgrade the existing npm workspaces in place. Keep Node 24 LTS, strict TypeScript 6, React 19, Express 5, Tailwind 4, Vite 8 and Vitest 5. Keep Zod contracts in `shared/src`, the SPA in `client` and API, pipeline, rules and persistence in `server`.

Today the server uses synchronous `better-sqlite3`, filesystem uploads, optional shared-secret access and an in-memory `AdminSessionStore`. The SPA gates all routes behind a session check, serves the dashboard at `/` and renders a reference page. Reruns clear stage logs. The requirements below describe v2.

Deploy a single native Render Free Web Service. Express serves the built SPA with history fallback outside `/api`. Build with `npm ci --include=dev && npm run build` and start with `npm run start`. Connect async `pg` to a **fresh** Neon Free Tier PostgreSQL database via secret `DATABASE_URL`. Retain SQLite separately without importing it. Apply migrations before accepting traffic. Preserve `NODE_VERSION=24`, production mode and proxy-aware secure cookies. Remove reliance on `DATABASE_PATH`, `UPLOAD_DIR` and shared admin secrets. Keep `GEMINI_API_KEY` server-only and existing model configuration for live use. No paid always-on worker is required.

## Browser routes

| Route | Access and behavior |
| --- | --- |
| `/` | Public product page explaining AI extraction and deterministic financial rules. **Try Live Demo** creates a sandbox. **Sign Up** and **Log In** open the respective forms. |
| `/login`, `/signup` | Public email and password forms with validation and recoverable errors. Success opens the dashboard or a safe local protected return path. |
| `/dashboard` | Protected KPI summary and recent activity, or onboarding while the real workspace has no runs. |
| `/upload` | Protected single and batch PDF intake. Only demo users see the sample picker. |
| `/runs` | Protected searchable, sortable, paginated attempt history with filters, CSV export and links to detail. |
| `/runs/:id` | Protected PDF preview, extracted and normalized facts, live timeline, rule evidence, risk, explanation, review, attempt navigation and rerun action. |
| `/vendors` | Protected create, read, edit and delete. Show alias, tax ID, similarity warnings and blocked status. |
| `/purchase-orders` | Protected manual or PDF-assisted creation, detail, update and safe deletion. Show posting and reversal history, billed and remaining cents and quantities by line. |
| `/reference` | Replace the history entry with `/vendors` and apply its auth guard. |

Real signup creates zero business records. Show three steps with links and progress derived from owned records — **Add a vendor**, **Create a purchase order**, **Upload an invoice**. Provide a subtle demo link. Never show “Load Sample Data” or reset controls to real users.

Approved value equals net ledger cents. Open PO exposure sums positive remaining balances on open POs. Pending reviews count current completed flagged attempts without a review. Count automated decisions by current decided attempt and show newest activity first, linking to individual attempts. Display reviews separately from recommendations. Reversed amounts and superseded attempts must never inflate KPIs.

`AuthProvider` owns session bootstrap, refresh, logout and centralized 401 handling. `ProtectedRoute` waits for bootstrap and redirects anonymous visitors to login. Keep public pages accessible during auth failures. Clear private state and abort requests, timers and EventSources on identity changes. Ignore stale responses. Use run SSE for detail and targeted polling for active batches only, one request at a time with retry backoff. Stop at terminal status or unmount.

## Identity and isolation

- Trim and lowercase emails before uniqueness checks and login. Hash real passwords using bcrypt with cost at least 12, reject input exceeding bcrypt's 72-byte limit and never store plaintext. Rate-limit auth attempts and use generic invalid-credential errors.
- Issue a fresh opaque random session token on authentication. Store its digest in PostgreSQL, rotate CSRF state and invalidate the replaced session. Use a host-only session cookie with `HttpOnly; Secure; SameSite=Lax; Path=/`. Enforce expiry and revoke on logout. Validate same-origin writes and the session-bound `x-csrf-token` header and CSRF cookie on authenticated mutations.
- Resolve the session and active user before protected access. Bind `owner_id = req.user.id` on every owned query, including joins, counts, exports, caches, files, settings and SSE replay. Fail closed on ownership errors. Reject client-supplied ownership fields. Carry authenticated ownership into queued jobs and event channels. Resolve identity and migration metadata as described in [SCHEMA](SCHEMA.md).
- Rate-limit live Gemini calls per real user across invoice extraction, PO extraction and explanation, including batch work. Charge actual provider attempts against a shared per-user budget. Preserve existing route limits. Return 429 with `Retry-After` for synchronous quota exhaustion. Record retryable extraction failure for queued work and use fallback text for explanation.

## Demo lifecycle

`POST /api/auth/demo` creates a distinct temporary identity and session. Seed only that owner using synthetic vendors and test POs from `server/src/db/seed-data.ts` and samples from `server/test-invoices/scenarios.json`, PDFs and `ground_truth.json`. Validate fixture mappings and prepare deterministic extraction responses. Entering demo from a real account switches sessions and leaves its data intact.

Run actual deterministic checks against the sandbox's current balances. Resolve known PDFs by digest and fixture version. Use deterministic explanation templates. Never call Gemini from demo. Reject unsupported demo files with 422 and direct users to supported samples. Default `DEMO_STAGE_DELAY_MS` to 500 between stages, configurable around 400–700 ms for UI and 0 in tests. Delay outside transactions. Label the sandbox and expose Reset Demo only there.

Reset atomically replaces the caller's sandbox with a freshly seeded demo identity and session, retaining the original expiry. Retire the old identity, streams and jobs. Roll back on seed failure. Expire access 24 hours after creation, including active streams. Purge expired demo identities and dependents on startup, hourly while awake and on demo entry after idle periods. Serialize cleanup against active writes and recheck demo status and expiry. Real accounts are never cleanup candidates.

## HTTP contracts

All paths below are relative to `/api`. JSON responses default to 200. **New** marks added routes. Existing routes use the target contracts below. Preserve Zod validation in `shared/src/api.ts`, `entities.ts`, `reference.ts`, `po-extraction.ts`, `invoice.ts` and `pipeline.ts` with the changes here and in SCHEMA. No response exposes hashes of credentials, filesystem paths or another owner's data.

### Public and session endpoints

| Method and path | Request and result |
| --- | --- |
| GET `/health` | Public database readiness, `ok`, `db`, model identifiers and timestamp. Remove SQLite `wal`. Return 503 when unavailable. |
| GET `/auth/session` | Public session snapshot `{authenticated,user,csrf_token,session_expires_at}`. Anonymous fields after the boolean are null. User contains `id,email,is_demo,expires_at`. |
| POST `/auth/signup` **New** | `{email,password}` → 201 and authenticated snapshot. Duplicate email returns 409. |
| POST `/auth/login` | Replace `{secret}` with `{email,password}` → authenticated snapshot or 401. |
| POST `/auth/demo` **New** | Empty body → 201 and demo snapshot. |
| POST `/auth/logout` | Revoke current session and clear cookies → `{ok:true}`. |

All remaining endpoints require authentication. Keep optional `GET /smoke/sse` diagnostic-only, behind auth and disabled in production.

### Runs and files

| Method and path | Request and result |
| --- | --- |
| POST `/runs` | Multipart `file` or demo-only JSON `{sample}` → 202 `{run}`. |
| POST `/runs/batch` | Multipart `files`, 1–15 PDFs. Validate all before committing any → 202 `{runs}` in input order. Processing outcomes are independent. |
| GET `/runs/batch-status?ids=a,b` **New** | 1–15 unique IDs → `{items:[{id,status,decision}]}`. Return 404 for any unavailable ID. Register before `/runs/:id`. |
| GET `/runs` | Preserve `ListRunsQuerySchema` filters, search, sorting and pagination → `{items,total,page,pageSize}`. Default page size 20, maximum 100. |
| GET `/runs/export` | Preserve `ExportRunsQuerySchema` filters without pagination. Default to completed approvals. Return escaped, formula-safe CSV with attempt, automated and review outcomes. |
| GET `/runs/:id` | `RunDetail` with run, stage_logs, extracted, normalised, vendor_match, po_match and rules. Include attempt linkage and review fields on the run. |
| POST `/runs/:id/rerun` | Empty body → 202 `{run}` for a linked attempt. Reject active or superseded parents with 409. |
| POST `/runs/:id/review` **New** | `{decision:'APPROVED' \| 'REJECTED',note:string}` → `{run}` with audit fields. See review rules. |
| GET `/runs/:id/events` | `text/event-stream` with replay and live progress. |
| GET `/runs/:id/file` | Stream the owned PDF inline with sanitized filename, `application/pdf` and private no-store caching. |

Enforce PDF extension, MIME, signature, parseability and configured page limit before acceptance. Cap each invoice and PO at **10 MB (10,485,760 bytes)** or the lower owner setting. Bound multipart processing and atomically persist validated bytes and references before acknowledging work. Reject oversized files even if settings attempt to raise the hard cap. Never depend on Render `/tmp` for retrieval.

### Reference data and dashboard

| Method and path | Request and result |
| --- | --- |
| GET `/stats` | Extend `RunStats` with `approved_value_cents`, `open_po_exposure_cents`, `pending_reviews`, `recent_activity` and onboarding progress. |
| GET, POST `/vendors` | `{items}` or `CreateVendorRequest` → 201 `{vendor}`. Retain similarity confirmation and conflict checks per owner. |
| PATCH, DELETE `/vendors/:id` | `UpdateVendorRequest` → `{vendor}`, or delete unused vendor → `{ok:true,id}`. |
| GET, POST `/purchase-orders` | `{items}` with balances or `CreatePurchaseOrderRequest` plus optional `uploaded_file_id` → 201 `{purchase_order}`. Validate vendor, reference, dates, lines and confirmed tax. |
| POST `/purchase-orders/extract` | Multipart `file` → `{draft,uploaded_file_id}`. Retain warnings and suggestions. Explicit confirmation creates the PO. |
| GET, PATCH `/purchase-orders/:id` | GET returns the PO with balances and ledger. PATCH permits `status` and `valid_until` and returns `{purchase_order}`. |
| DELETE `/purchase-orders/:id` **New** | Delete unused PO → `{ok:true,id}`. Preserve referenced records and return 409 for unsafe deletions. |
| GET `/purchase-orders/:id/file` **New** | Owned source PDF with the same safeguards as run files, or 404. |
| GET, PATCH `/settings` | `{settings}` from defaults and owner overrides. Validate partial updates atomically. Limit `max_upload_size_mb` to 1–10. |
| GET `/samples` | Demo only → `{items}` from the sample manifest. |
| POST `/demo/reset` | Demo only → replacement authenticated snapshot. Remove the global admin reset contract. |

## Pipeline, decisions and audit

Persist `queued → running → completed` or `failed`. Log inputs, outputs, timing and errors for each stage in order.

1. **intake** validates the stored file and metadata.
2. **extraction** reads a versioned owner cache or obtains validated structured fields from Gemini or demo fixtures.
3. **normalisation** canonicalizes identifiers, dates, currency, money and scaled values. Preserve ambiguity. Confidence alone only changes UI warnings.
4. **vendor_check** matches normalized names and aliases, status and tax identity.
5. **po_match** resolves one explicit PO and verifies vendor, dates, currency and status.
6. **rules** gathers evidence for arithmetic, lines, totals, duplicate and cumulative checks.
7. **decision** repeats mutable checks under the locks in SCHEMA. Commit final rule evidence, recommendation, reasons, risk score, stage result and any posting together.
8. **explanation** runs after commit. Generate plain-language reasoning and optional vendor draft from persisted facts. Fall back to a deterministic explanation on provider failure. Never clear a committed decision or post twice during recovery.

For SSE, authorize before opening headers. Subscribe by owner and attempt before reading the snapshot, buffer live arrivals, replay persisted events after numeric `Last-Event-ID` and drain in order without duplicates. Preserve `stage_started`, `stage_completed`, `run_completed` and `run_failed` with `event_id`, `run_id` and relevant stage, status and payload. Send heartbeat comments every 15 seconds. Recheck session validity during streaming. Release listeners and timers on terminal event, disconnect, revocation or expiry.

### Deterministic rules

Use the existing rule engine and retain explanations for all signals. Resolve competing outcomes in descending priority.

1. **Reject** blocked vendors, exact duplicates and non-positive invoice totals.
2. **Request info** for missing or ambiguous required invoice facts, including missing PO, tax ID or currency. Never infer USD or guess a PO.
3. **Flag for review** for unknown or ambiguous vendors, unverifiable or mismatched tax IDs, unsupported currency, multiple or invalid POs, suspected duplicates, reconciliation failures or exceeded caps.
4. **Approve** when no blocking condition remains. Show warnings and their evidence.

Default matching and financial behavior follows these rules.

- Accept exact vendor names or aliases, then probable similarity strictly above 0.80 with a lead of at least 0.05. Tax ID distance zero passes, one warns and larger differences flag.
- Compare same-owner vendors by ID when both exist, otherwise by nonempty normalized name. Same invoice number and total is exact. Same number with changed total or same total within seven days is suspected. Exclude the current attempt lineage. Include other current committed Approve, Flag for review and Reject decisions even while explanation is running, plus reviewer rejections. Exclude failed pre-decision and Request info attempts.
- Require one open USD PO matching the vendor and covering the invoice date inclusively. Preserve arithmetic and tax reconciliation using the settings snapshot. Match ordinary lines by exact normalized description then token similarity ≥0.80 with a ≥0.05 lead. Aggregate by PO line before checking remaining quantity. Configured extra charges count toward the total only.
- Apply default 200 basis points tolerance to unit price, single invoice total and cumulative PO value. Warn above nominal through the inclusive cap. Never apply price tolerance to quantities. Use integer arithmetic and rounding from SCHEMA. No model may alter a rule result or write a ledger entry.

### Reruns and human review

A rerun preserves the source PDF, previous attempts, logs and reviews. Snapshot current settings. Keep the prior financial effect until the child successfully commits a decision. Atomically reverse the prior active posting and post any replacement. A failed pre-decision child leaves balances unchanged. See SCHEMA for lineage and retry rules.

Only the financially current completed `Flag for review` run accepts a review. Block review while a newer attempt is active. Require a nonblank trimmed note and authenticated reviewer. Serialize with reruns and other decisions. Re-read PO state under lock when matched. Approval requires an eligible PO, valid positive amount, resolvable lines, available quantities, price and cumulative limits, eligible vendor and no exact duplicate. Reject unsafe approvals with 409 and leave review pending. Rejection can resolve an unmatched PO and never posts. Preserve automated fields and record the review once. Show both outcomes and the audit trail.

## Errors and boundaries

Return `{error:{code,message,details?}}` before streaming. Use 400 for malformed input, 401 for absent or expired authentication, 403 for CSRF or demo-only violations, 404 for missing or foreign resources, 409 for state conflicts, 413 for size, 415 for file type, 422 for unusable documents, 429 for limits and 5xx for service failures. Keep SQL, secrets and document contents out of errors and logs. Persist sanitized asynchronous failures and publish terminal events. Retry transient infrastructure errors only with idempotent writes.

**Non-goals** include Docker, Kubernetes, microservices, Kafka, Redis, subscriptions, payments, full double-entry general ledger, payroll, tax processing beyond invoice checks, enterprise organizations, RBAC, extra AI chatbots and autonomous agents.
