# VOLT v2.0 PostgreSQL schema

This is the target contract for [SPEC](SPEC.md). The current `server/src/db/migrations.ts` creates six SQLite business tables plus `_migrations`. Migrations `001_initial_schema`, `002_vendor_ids_without_hyphen` and `003_merge_duplicate_legacy_vendor_ids` belong to that SQLite history. Start a separate PostgreSQL migration sequence on a fresh database. Retain SQLite separately. Do not replay SQLite SQL, copy its migration markers, import rows or assign legacy records to a user.

## Conventions

- Column lists are exhaustive. `?` means nullable with default NULL. Other columns are NOT NULL. Absence of a default requires an explicit value. `created_at`, `updated_at` and `applied_at` default to `now()`. Use UTC instants and ISO calendar dates.
- Every table below except `users` and `_migrations` includes `owner_id UUID REFERENCES users(id) ON DELETE CASCADE`. A declared **owned key** means `PRIMARY KEY (owner_id,id)`. All references between owned tables include `owner_id` in both the foreign and referenced keys, with `ON DELETE NO ACTION` unless stated. Index referencing columns with owner first.
- `users.id` is the ownership root. Authenticate by unique session digest, then require the joined account to be active. After authentication bind the server identity on every query. Global migration metadata has no tenant and is inaccessible through business routes.
- Permit whole-owner deletion only through controlled demo retirement. Use a transaction to remove the entire demo graph. Deny ordinary updates and deletes of financial entries and historical attempts. Preserve referenced vendors, POs and files.
- Use parameterized SQL on `pg`. PostgreSQL `BIGINT` values arrive as decimal strings. Parse with `BigInt` and check bounds before converting to safe integer JSON numbers. Reject out-of-range input or results before persistence or serialization. Never silently round a database integer.

## Identity and migration metadata

### users

| Columns | Constraints |
| --- | --- |
| `id UUID` | Primary key, generated UUID |
| `email TEXT?`, `password_hash TEXT?` | Unique email, trimmed, lowercase and nonempty when present. Real users require both. |
| `is_demo BOOLEAN DEFAULT false`, `expires_at TIMESTAMPTZ?` | Demo requires null email and hash plus expiry after creation and within 24 hours. Real users have null expiry. |
| `created_at TIMESTAMPTZ` | Index `(expires_at) WHERE is_demo` for cleanup. |

### sessions

`owner_id UUID`, `token_hash BYTEA` primary key, `csrf_token TEXT`, `created_at TIMESTAMPTZ`, `expires_at TIMESTAMPTZ`. Require a 32-byte SHA-256 token digest and nonempty random CSRF token. Expiry must follow creation and cannot extend demo access. Index `(owner_id,expires_at)` and `(expires_at)`. Delete on logout or rotation. Recheck both user and session expiry on access.

### _migrations

`id TEXT PRIMARY KEY`, `applied_at TIMESTAMPTZ`. Serialize migration runners with a database advisory lock. Commit each migration and its marker in one transaction. Repeated startup skips applied IDs.

## Reference data and files

### vendors

Owned key. Columns are `owner_id UUID`, `id TEXT`, `name TEXT`, `normalized_name TEXT`, `aliases JSONB DEFAULT '[]'`, `tax_id TEXT?`, `status TEXT` and `created_at TIMESTAMPTZ`.

- Keep existing vendor identifiers such as `VND001` owner-local. Require nonempty names, an array of string aliases and status `approved` or `blocked`.
- Unique `(owner_id,normalized_name)` and unique `(owner_id,tax_id)` for non-null normalized tax IDs. Check alias/name collisions under the owner lock. Index `(owner_id,status)`.

### uploaded_files

Owned key. Columns are `owner_id UUID`, `id UUID`, `file_name TEXT`, `mime_type TEXT`, `size_bytes INTEGER`, `sha256 BYTEA`, `content BYTEA` and `created_at TIMESTAMPTZ`.

- Enforce `mime_type = 'application/pdf'`, `size_bytes BETWEEN 1 AND 10485760`, `octet_length(content) = size_bytes` and `octet_length(sha256) = 32`. Compute SHA-256 from the accepted bytes. Store a sanitized display name.
- Index `(owner_id,sha256)`. Identical bytes can represent separate submissions. A digest alone is never authorization or a posting key. Only the dedicated PDF endpoints read content for delivery.
- PO extraction keeps the draft file under its owner until linked. Invoice attempts share the original file. Protect all linked bytes from deletion.

### purchase_orders

Owned key. `id` stores the validated PO reference, allowing different owners to reuse a reference.

| Columns | Constraints |
| --- | --- |
| `owner_id UUID`, `id TEXT`, `vendor_id TEXT`, `uploaded_file_id UUID?` | Owned FKs to vendors and uploaded_files. Manual creation can omit a PDF. |
| `currency TEXT DEFAULT 'USD'`, `line_items JSONB` | USD only. Array of 1–100 validated lines. |
| `subtotal_cents BIGINT`, `tax_cents BIGINT`, `total_cents BIGINT` | Each nonnegative. Total equals subtotal plus tax. |
| `valid_from DATE`, `valid_until DATE`, `status TEXT`, `created_at TIMESTAMPTZ` | Start ≤ end. Status `open` or `closed`. |

Index `(owner_id,vendor_id)` and `(owner_id,status)`. Each line contains unique positive `line_number`, `description`, positive `quantity_e4`, nonnegative `unit_price_e4` and `amount_cents`. Validate sums and line identity when registering the PO. Derive balances from ledger entries.

## Processing and audit

### runs

Owned key. Preserve existing run identifiers as text. The table below maps the SQLite fields and v2 additions. Replace `file_path` entirely with `uploaded_file_id`.

| Columns | Constraints and meaning |
| --- | --- |
| `owner_id UUID`, `id TEXT`, `parent_run_id TEXT?`, `attempt_number INTEGER DEFAULT 1` | Owned self-FK. Root has null parent and attempt 1. Child has distinct parent and attempt >1. |
| `status TEXT`, `origin TEXT` | `queued/running/completed/failed` and `upload/sample/seed` respectively. |
| `file_name TEXT`, `uploaded_file_id UUID`, `file_hash TEXT` | Owned file FK. Lowercase hex SHA-256 from the stored file replaces nullable legacy hash. |
| `vendor_id TEXT?`, `vendor_name_norm TEXT?`, `po_id TEXT?` | Owned vendor and purchase order FKs. Preserve unmatched evidence in stage output. |
| `invoice_number_norm TEXT?`, `invoice_date DATE?`, `invoice_total_cents BIGINT?` | Allow non-positive extracted totals so rejection is auditable. |
| `decision TEXT?`, `risk_score INTEGER?` | `Approve`, `Flag for review`, `Reject` or `Request info`. Risk 0–100. A committed decision remains present through explanation. |
| `decision_reasons JSONB?`, `billed_lines JSONB?` | Arrays of shared decision reasons and normalized line allocations. The ledger is authoritative for balances. |
| `explanation TEXT?`, `vendor_email_draft TEXT?` | Generated or fallback text. |
| `reviewer_decision TEXT?`, `reviewer_note TEXT?`, `reviewed_by UUID?`, `reviewed_at TIMESTAMPTZ?` | Keep lowercase `approved/rejected` internally. Map uppercase requests at the route. Reviewer references `users(id)` and equals owner. |
| `settings_snapshot JSONB`, `error_message TEXT?` | Full validated settings object at enqueue and sanitized failure text. |
| `created_at TIMESTAMPTZ`, `completed_at TIMESTAMPTZ?` | Terminal time for completed or failed attempts. |

- Unique `(owner_id,parent_run_id) WHERE parent_run_id IS NOT NULL` ensures one child per attempt. Under lock require parent terminal, child number = parent number + 1, same file and same owner. Retry a failed child by linking its own successor.
- All review fields must be null together or present together with nonblank note, completed status and automated `Flag for review`. Guard the transition with `reviewer_decision IS NULL`.
- Index owner plus each of status, decision, po_id, vendor_id, vendor_name_norm and invoice_number_norm. Add `(owner_id,created_at DESC,id DESC)` and `(owner_id,vendor_id,invoice_number_norm,invoice_total_cents)`. Duplicate candidates are allowed to exist for audit.
- Follow parent links to the root. The highest numbered attempt with committed decision in each chain is financially current. A newer queued, running pre-decision or failed pre-decision attempt does not displace it. For review, block while a newer attempt is active and reject superseded decisions.

### stage_logs

`owner_id UUID`, `id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`, `run_id TEXT`, `stage TEXT`, `status TEXT`, `input JSONB?`, `output JSONB?`, `error TEXT?`, `started_at TIMESTAMPTZ`, `ended_at TIMESTAMPTZ?`, `duration_ms INTEGER?`.

Owned run FK. Unique `(owner_id,run_id,stage)` and replay index `(owner_id,run_id,id)`. Check stage against `intake, extraction, normalisation, vendor_check, po_match, rules, decision, explanation`. Status is `running, success, failed, skipped`. Check nonnegative duration and end ≥ start when present. Inputs and outputs are structured stage objects. Finish each row once and preserve terminal logs on rerun.

### extraction_cache

`owner_id UUID`, `file_hash TEXT`, `extraction_version TEXT`, `model TEXT`, `extracted_json JSONB`, `created_at TIMESTAMPTZ`. Primary key `(owner_id,file_hash,extraction_version)`. Use hex digest and document-kind-qualified extraction versions so invoice and PO schemas cannot collide. Validate the versioned structured extraction before caching. Keep model or fixture provenance. Insert on conflict without replacing another result.

### settings

`owner_id UUID`, `key TEXT`, `value JSONB`, `updated_at TIMESTAMPTZ`. Primary key `(owner_id,key)`. Store typed scalar overrides for shared `SettingKeySchema` keys only. Merge with defaults from `server/src/db/seed-data.ts`, validate the complete `SettingsMapSchema` and snapshot at run creation. Keep `max_upload_size_mb` within 1–10 and the lookalike threshold below the probable threshold. Empty workspaces need no seeded setting rows.

### ledger_entries

Owned key. Positive magnitudes for both entry types allow a reversal to copy the original exactly.

| Columns | Constraints |
| --- | --- |
| `owner_id UUID`, `id UUID`, `purchase_order_id TEXT`, `run_id TEXT` | Owned PO and run FKs. A reversal records the new attempt that caused it. |
| `entry_type TEXT`, `amount_cents BIGINT`, `billed_lines_json JSONB` | `POSTING` or `REVERSAL`, positive cents and array of allocations. |
| `reversal_of UUID?` | Owned self-FK. Required only for reversals. Must reference a distinct posting on the same PO. |
| `created_by UUID?`, `created_at TIMESTAMPTZ` | Human actor references `users(id)` and equals owner. Null denotes system execution. |

- Unique `(owner_id,run_id,entry_type)` allows one posting and at most one reversal caused by an attempt. Unique `(owner_id,reversal_of) WHERE reversal_of IS NOT NULL` permits exactly one correction of a given posting.
- Index `(owner_id,purchase_order_id,created_at,id)`. Validate referenced entry type, matching PO, lineage, cents and identical allocations in the insert transaction. Restrict ordinary ledger access to SELECT and INSERT.
- Aggregate allocations by `po_line_number` with `quantity_e4` and `amount_cents`. Exclude extra charges from line usage but include them and tax in the invoice total. Compute net cents and quantities by adding postings and subtracting reversals. Remaining equals ordered minus net billed. Preserve negative nominal balances within allowed tolerance.

## Arithmetic and transaction protocol

Parse decimal inputs as strings at the boundary. Store normalized quantities and unit prices as integers scaled by `10_000` everywhere, including shared DTOs, fixtures, normalized stage results, allocations and `billed_quantity_e4` / `remaining_quantity_e4`. Reject excess precision on manual entry and flag invalid extraction. Raw document evidence may retain original strings. Reuse the exact parsing approach in `server/src/services/po-money.ts`.

For nonnegative values use BigInt integer division. Line cents equal `(quantity_e4 * unit_price_e4 + 500000) / 1000000`. A tolerance cap equals `base + (base * tolerance_bps + 5000) / 10000` in the base unit. Round each line once before summing. Never add decimal quantities or use floating-point money in `evalLineItemsVsPo()`.

1. **Acquire locks.** Use one checked-out client and `BEGIN` at READ COMMITTED. For financial decisions, review, rerun creation and conflicting reference changes, lock the owner first with `SELECT id FROM users WHERE id = $1 FOR UPDATE`. This serializes duplicate checks across different POs for one user. Lock relevant attempts in ID order, then affected POs in ID order with `SELECT * FROM purchase_orders WHERE owner_id = $1 AND id = $2 FOR UPDATE`. Recheck ownership, lifecycle and eligibility. Never await a model call while holding locks.
2. **Automated decision.** After locking, reload mutable vendor and PO facts, duplicate candidates and net ledger usage. Exclude the same lineage from duplicate matching. Recalculate rules and save decision evidence and decision log. Insert a posting only for approval. Commit before publishing success or starting explanation.
3. **Rerun.** Enqueue one linked child under the parent lock. At decision time lock both old and new POs if different. Reverse the active ancestor posting, if any, before checking replacement capacity within that same transaction. A committed non-approval removes prior billing. Any failure before commit rolls back the reversal too.
4. **Review.** Recheck pending status, latest eligible decision, reviewer and note. Revalidate approval under the same locks and insert one posting in the same transaction as the guarded review update. Rejection writes only the audit fields. No matched PO means approval is unavailable.
5. **Recovery.** Roll back and release on failure. Retry transient conflicts in a bounded fresh transaction. On uncertain commit, reread run, log and unique ledger keys before retry. A committed decision resumes explanation only. Concurrent review or rerun requests return 409 without duplicating effects. Rebuild queued work from durable rows after restart.
