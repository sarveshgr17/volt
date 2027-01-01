import {
  BilledLineSchema,
  DecisionReasonSchema,
  ExtractedInvoiceSchema,
  NormalisedInvoiceSchema,
  RuleResultSchema,
  RunDetailSchema,
  RunRecordSchema,
  RunStatsSchema,
  SettingsMapSchema,
  type BilledLine,
  type Decision,
  type DecisionReason,
  type ExtractedInvoice,
  type NormalisedInvoice,
  type ReviewerDecision,
  type RuleResult,
  type RunDecisionFilter,
  type RunDetail,
  type RunOrigin,
  type RunRecord,
  type RunSortField,
  type RunStats,
  type RunStatus,
  type SettingsMap,
  type SortDirection,
} from '@volt/shared';
import { storePdf } from './uploaded-files.repo.js';
import { OWNER_ID, transaction, safeInteger, type Database } from './connection.js';
import { getAllSettings } from './settings.repo.js';
import { listStageLogsByRunId } from './stage-logs.repo.js';

export interface CreateRunInput {
  id: string;
  status?: RunStatus;
  origin: RunOrigin;
  file_name: string;
  content: Buffer;
  settings_snapshot: SettingsMap;
  created_at?: string;
}

export interface UpdateRunInput {
  status?: RunStatus;
  vendor_id?: string | null;
  vendor_name_norm?: string | null;
  po_id?: string | null;
  invoice_number_norm?: string | null;
  invoice_date?: string | null;
  invoice_total_cents?: number | null;
  decision?: Decision | null;
  risk_score?: number | null;
  decision_reasons?: DecisionReason[] | null;
  billed_lines?: BilledLine[] | null;
  explanation?: string | null;
  vendor_email_draft?: string | null;
  reviewer_decision?: ReviewerDecision | null;
  reviewer_note?: string | null;
  reviewed_at?: string | null;
  error_message?: string | null;
  completed_at?: string | null;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export interface ListRunsFilters {
  decision?: RunDecisionFilter;
  status?: RunStatus | 'all';
  vendor?: string;
  vendorId?: string;
  poId?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  q?: string;
  sortBy?: RunSortField;
  sortDir?: SortDirection;
  page?: number;
  pageSize?: number;
}

export interface RunExportRow {
  run_id: string;
  status: string;
  decision: string | null;
  vendor_id: string | null;
  vendor_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  po_number: string | null;
  currency: string | null;
  subtotal_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  risk_score: number | null;
  reviewer_decision: string | null;
  completed_at: string | null;
}

const SORT_COLUMN_SQL: Record<RunSortField, string> = {
  created_at: 'runs.created_at',
  invoice_number: "lower(NULLIF(runs.invoice_number_norm, ''))",
  vendor: "lower(COALESCE(NULLIF(v.name, ''), NULLIF(runs.vendor_name_norm, '')))",
  invoice_total_cents: 'runs.invoice_total_cents',
  invoice_date: 'runs.invoice_date',
  decision: 'runs.decision',
  risk_score: 'runs.risk_score',
};

function buildRunsOrderBySql(
  sortBy: RunSortField = 'created_at',
  sortDir: SortDirection = 'desc',
): string {
  const direction = sortDir === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${SORT_COLUMN_SQL[sortBy]} ${direction} NULLS LAST, runs.created_at DESC, runs.id ASC`;
}

function buildRunsWhereClause(filters: ListRunsFilters): {
  whereSql: string;
  params: unknown[];
} {
  const clauses = ['runs.owner_id = $1'];
  const params: unknown[] = [OWNER_ID];
  const bind = (value: string) => `$${params.push(value)}`;
  if (filters.decision === 'needs_attention') {
    clauses.push("runs.decision IN ('Flag for review', 'Request info')");
  } else if (filters.decision && filters.decision !== 'all') {
    clauses.push(`runs.decision = ${bind(filters.decision)}`);
  }
  if (filters.status && filters.status !== 'all')
    clauses.push(`runs.status = ${bind(filters.status)}`);
  if (filters.vendorId) clauses.push(`runs.vendor_id = ${bind(filters.vendorId)}`);
  if (filters.poId) clauses.push(`runs.po_id = ${bind(filters.poId)}`);
  if (filters.vendor) {
    const pattern = bind(`%${escapeLikePattern(filters.vendor)}%`);
    clauses.push(
      `(runs.vendor_id = ${bind(filters.vendor)} OR v.name ILIKE ${pattern} OR runs.vendor_name_norm ILIKE ${pattern})`,
    );
  }
  if (filters.dateFrom) clauses.push(`runs.created_at >= ${bind(filters.dateFrom)}`);
  if (filters.dateTo) clauses.push(`runs.created_at <= ${bind(filters.dateTo)}`);
  const term = filters.search ?? filters.q;
  if (term) {
    const pattern = bind(`%${escapeLikePattern(term)}%`);
    const fields = [
      'runs.id',
      'runs.file_name',
      'runs.invoice_number_norm',
      'v.name',
      'runs.vendor_name_norm',
      'runs.po_id',
    ];
    clauses.push('(' + fields.map((field) => `${field} ILIKE ${pattern}`).join(' OR ') + ')');
  }
  return { whereSql: `WHERE ${clauses.join(' AND ')}`, params };
}

export interface ListRunsResult {
  items: RunRecord[];
  total: number;
  page: number;
  pageSize: number;
}

function extractNestedPayload(
  output: Record<string, unknown> | null,
  preferredKey: string,
): unknown {
  if (output === null) return null;
  if (preferredKey in output) {
    return output[preferredKey];
  }
  return output;
}

export async function createRun(db: Database, input: CreateRunInput): Promise<RunRecord> {
  return transaction(db, async (client) => {
    const file = await storePdf(client, input.file_name, input.content);
    const { rows } = await client.query(
      `INSERT INTO runs (owner_id,id,status,origin,file_name,uploaded_file_id,file_hash,settings_snapshot,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        OWNER_ID,
        input.id,
        input.status ?? 'queued',
        input.origin,
        file.fileName,
        file.id,
        file.hash,
        SettingsMapSchema.parse(input.settings_snapshot),
        input.created_at ?? new Date().toISOString(),
      ],
    );
    return RunRecordSchema.parse(rows[0]);
  });
}

export async function createRunsBatch(
  db: Database,
  inputs: readonly CreateRunInput[],
): Promise<RunRecord[]> {
  return transaction(db, async (client) => {
    const runs: RunRecord[] = [];
    for (const input of inputs) runs.push(await createRun(client, input));
    return runs;
  });
}

export async function getRunById(db: Database, id: string): Promise<RunRecord | null> {
  const { rows } = await db.query('SELECT * FROM runs WHERE owner_id=$1 AND id=$2', [OWNER_ID, id]);
  return rows[0] ? RunRecordSchema.parse(rows[0]) : null;
}

/**
 * Fetch a run together with its stage logs and parsed audit/extracted payloads.
 */
export async function getRunDetailById(db: Database, id: string): Promise<RunDetail | null> {
  const run = await getRunById(db, id);
  if (!run) {
    return null;
  }

  const stageLogs = await listStageLogsByRunId(db, id);

  let extracted: ExtractedInvoice | null = null;
  let normalised: NormalisedInvoice | null = null;
  let vendorMatch: Record<string, unknown> | null = null;
  let poMatch: Record<string, unknown> | null = null;
  let rules: RuleResult[] | null = null;

  for (const log of stageLogs) {
    if (log.status !== 'success' || log.output === null) {
      continue;
    }

    switch (log.stage) {
      case 'extraction': {
        const raw = extractNestedPayload(log.output, 'invoice');
        extracted = ExtractedInvoiceSchema.parse(raw);
        break;
      }
      case 'normalisation': {
        const raw = extractNestedPayload(log.output, 'normalised');
        normalised = NormalisedInvoiceSchema.parse(raw);
        break;
      }
      case 'vendor_check': {
        vendorMatch = log.output;
        break;
      }
      case 'po_match': {
        poMatch = log.output;
        break;
      }
      case 'rules': {
        const raw = extractNestedPayload(log.output, 'rules');
        rules = RuleResultSchema.array().parse(raw);
        break;
      }
      default:
        break;
    }
  }

  return RunDetailSchema.parse({
    run,
    stage_logs: stageLogs,
    extracted,
    normalised,
    vendor_match: vendorMatch,
    po_match: poMatch,
    rules,
  });
}

/**
 * Update mutable fields on a run row inside a parameterized statement.
 */
export async function updateRun(
  db: Database,
  id: string,
  patch: UpdateRunInput,
): Promise<RunRecord> {
  const assignments: string[] = [];
  const params: unknown[] = [OWNER_ID, id];

  const pushField = (column: string, value: unknown): void => {
    assignments.push(`${column} = $${params.push(value)}`);
  };

  if (patch.status !== undefined) pushField('status', patch.status);
  if (patch.vendor_id !== undefined) pushField('vendor_id', patch.vendor_id);
  if (patch.vendor_name_norm !== undefined) pushField('vendor_name_norm', patch.vendor_name_norm);
  if (patch.po_id !== undefined) pushField('po_id', patch.po_id);
  if (patch.invoice_number_norm !== undefined) {
    pushField('invoice_number_norm', patch.invoice_number_norm);
  }
  if (patch.invoice_date !== undefined) pushField('invoice_date', patch.invoice_date);
  if (patch.invoice_total_cents !== undefined) {
    pushField(
      'invoice_total_cents',
      patch.invoice_total_cents === null ? null : safeInteger(patch.invoice_total_cents),
    );
  }
  if (patch.decision !== undefined) pushField('decision', patch.decision);
  if (patch.risk_score !== undefined) pushField('risk_score', patch.risk_score);
  if (patch.decision_reasons !== undefined) {
    pushField(
      'decision_reasons',
      patch.decision_reasons !== null
        ? JSON.stringify(DecisionReasonSchema.array().parse(patch.decision_reasons))
        : null,
    );
  }
  if (patch.billed_lines !== undefined) {
    pushField(
      'billed_lines',
      patch.billed_lines !== null
        ? JSON.stringify(BilledLineSchema.array().parse(patch.billed_lines))
        : null,
    );
  }
  if (patch.explanation !== undefined) pushField('explanation', patch.explanation);
  if (patch.vendor_email_draft !== undefined) {
    pushField('vendor_email_draft', patch.vendor_email_draft);
  }
  if (patch.reviewer_decision !== undefined) {
    pushField('reviewer_decision', patch.reviewer_decision);
  }
  if (patch.reviewer_note !== undefined) pushField('reviewer_note', patch.reviewer_note);
  if (patch.reviewed_at !== undefined) pushField('reviewed_at', patch.reviewed_at);
  if (patch.error_message !== undefined) pushField('error_message', patch.error_message);
  if (patch.completed_at !== undefined) pushField('completed_at', patch.completed_at);

  if (assignments.length === 0) {
    const existing = await getRunById(db, id);
    if (!existing) {
      throw new Error(`Run not found (${id})`);
    }
    return existing;
  }

  const { rows } = await db.query(
    `UPDATE runs SET ${assignments.join(', ')} WHERE owner_id=$1 AND id=$2 RETURNING *`,
    params,
  );
  if (!rows[0]) throw new Error(`Run not found (${id})`);
  return RunRecordSchema.parse(rows[0]);
}

/**
 * List runs with optional filters and pagination.
 */
export async function listRuns(
  db: Database,
  filters: ListRunsFilters = {},
): Promise<ListRunsResult> {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const { whereSql, params } = buildRunsWhereClause(filters);
  const orderBySql = buildRunsOrderBySql(filters.sortBy, filters.sortDir);

  const source = `FROM runs LEFT JOIN vendors v ON runs.owner_id=v.owner_id AND runs.vendor_id=v.id ${whereSql}`;
  const count = await db.query<{ total: number }>(`SELECT count(*) AS total ${source}`, params);
  const { rows } = await db.query(
    `SELECT runs.* ${source} ${orderBySql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, offset],
  );
  return {
    items: RunRecordSchema.array().parse(rows),
    total: count.rows[0].total,
    page,
    pageSize,
  };
}

interface ExportSqlRow {
  run_id: string;
  status: string;
  decision: string | null;
  vendor_id: string | null;
  vendor_name: string | null;
  invoice_number_norm: string | null;
  invoice_date: string | null;
  po_id: string | null;
  po_currency: string | null;
  invoice_total_cents: number | null;
  risk_score: number | null;
  reviewer_decision: string | null;
  completed_at: string | null;
  normalisation_output: Record<string, unknown> | null;
}

function parseNormalisationOutput(obj: Record<string, unknown> | null): {
  subtotalCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
  currencyIso: string | null;
  invoiceNumber: string | null;
  poNumber: string | null;
} {
  const empty = {
    subtotalCents: null,
    taxCents: null,
    totalCents: null,
    currencyIso: null,
    invoiceNumber: null,
    poNumber: null,
  };
  if (!obj) return empty;
  return {
    subtotalCents:
      typeof obj.subtotal_cents === 'number' && Number.isSafeInteger(obj.subtotal_cents)
        ? obj.subtotal_cents
        : null,
    taxCents:
      typeof obj.tax_cents === 'number' && Number.isSafeInteger(obj.tax_cents)
        ? obj.tax_cents
        : null,
    totalCents:
      typeof obj.total_cents === 'number' && Number.isSafeInteger(obj.total_cents)
        ? obj.total_cents
        : null,
    currencyIso:
      typeof obj.currency_iso === 'string' && obj.currency_iso.trim().length > 0
        ? obj.currency_iso.trim()
        : null,
    invoiceNumber:
      typeof obj.invoice_number === 'string' && obj.invoice_number.trim().length > 0
        ? obj.invoice_number.trim()
        : null,
    poNumber:
      typeof obj.po_number === 'string' && obj.po_number.trim().length > 0
        ? obj.po_number.trim()
        : null,
  };
}

/**
 * Retrieve filtered and sorted runs for ERP CSV export in a single joined query.
 */
export async function getRunsForExport(
  db: Database,
  filters: ListRunsFilters = {},
  maxRows = 10_000,
): Promise<RunExportRow[]> {
  const { whereSql, params } = buildRunsWhereClause(filters);
  const orderBySql = buildRunsOrderBySql(filters.sortBy, filters.sortDir);
  const safeLimit = Math.max(1, Math.min(10_000, maxRows));

  const { rows } = await db.query<ExportSqlRow>(
    `SELECT
         runs.id AS run_id,
         runs.status AS status,
         runs.decision AS decision,
         runs.vendor_id AS vendor_id,
         COALESCE(NULLIF(v.name, ''), NULLIF(runs.vendor_name_norm, '')) AS vendor_name,
         runs.invoice_number_norm AS invoice_number_norm,
         runs.invoice_date AS invoice_date,
         runs.po_id AS po_id,
         po.currency AS po_currency,
         runs.invoice_total_cents AS invoice_total_cents,
         runs.risk_score AS risk_score,
         runs.reviewer_decision AS reviewer_decision,
         runs.completed_at AS completed_at,
         sl.output AS normalisation_output
       FROM runs
       LEFT JOIN vendors v ON runs.owner_id=v.owner_id AND runs.vendor_id = v.id
       LEFT JOIN purchase_orders po ON runs.owner_id=po.owner_id AND runs.po_id = po.id
       LEFT JOIN stage_logs sl
         ON sl.owner_id=runs.owner_id AND sl.run_id = runs.id
         AND sl.stage = 'normalisation'
         AND sl.status = 'success'
       ${whereSql}
       ${orderBySql}
       LIMIT $${params.length + 1}`,
    [...params, safeLimit],
  );

  return rows.map((row) => {
    const norm = parseNormalisationOutput(row.normalisation_output);
    return {
      run_id: row.run_id,
      status: row.status,
      decision: row.decision,
      vendor_id: row.vendor_id,
      vendor_name: row.vendor_name,
      invoice_number: row.invoice_number_norm ?? norm.invoiceNumber,
      invoice_date: row.invoice_date,
      po_number: row.po_id ?? norm.poNumber,
      currency: norm.currencyIso ?? row.po_currency,
      subtotal_cents: norm.subtotalCents,
      tax_cents: norm.taxCents,
      total_cents: row.invoice_total_cents ?? norm.totalCents,
      risk_score: row.risk_score,
      reviewer_decision: row.reviewer_decision,
      completed_at: row.completed_at,
    };
  });
}

/**
 * Retrieve candidate prior runs for duplicate detection per spec.md:
 * - Include completed runs with decision in ('Approve', 'Flag for review', 'Reject').
 * - Include any prior run with reviewer_decision = 'rejected'.
 * - Exclude Request info and Failed runs unless explicitly reviewer-rejected.
 */
export async function findDuplicateCandidates(
  db: Database,
  excludeRunId: string,
): Promise<RunRecord[]> {
  const { rows } = await db.query(
    `SELECT * FROM runs WHERE owner_id=$1 AND id<>$2 AND (
      (status='completed' AND decision IN ('Approve','Flag for review','Reject')) OR reviewer_decision='rejected')
      ORDER BY created_at DESC,id DESC`,
    [OWNER_ID, excludeRunId],
  );
  return RunRecordSchema.array().parse(rows);
}

export type PrepareRerunResult =
  { ok: true; run: RunRecord } | { ok: false; reason: 'not_found' | 'in_progress' };

/**
 * Atomically reset derived fields, clear stage logs, refresh settings_snapshot,
 * and re-queue an existing completed/failed run in one transaction.
 */
export async function prepareRunForRerunTransactionally(
  db: Database,
  runId: string,
): Promise<PrepareRerunResult> {
  return transaction(db, async (db): Promise<PrepareRerunResult> => {
    const existing = await getRunById(db, runId);
    if (!existing) {
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status === 'queued' || existing.status === 'running') {
      return { ok: false, reason: 'in_progress' };
    }

    const freshSettings = await getAllSettings(db);

    const { rows } = await db.query(
      `UPDATE runs
       SET status = 'queued',
           settings_snapshot = $3,
           vendor_id = NULL,
           vendor_name_norm = NULL,
           po_id = NULL,
           invoice_number_norm = NULL,
           invoice_date = NULL,
           invoice_total_cents = NULL,
           decision = NULL,
           risk_score = NULL,
           decision_reasons = NULL,
           billed_lines = NULL,
           explanation = NULL,
           vendor_email_draft = NULL,
           reviewer_decision = NULL,
           reviewer_note = NULL,
           reviewed_at = NULL,
           error_message = NULL,
           completed_at = NULL
       WHERE owner_id=$1 AND id=$2 AND status IN ('completed','failed') RETURNING *`,
      [OWNER_ID, runId, freshSettings],
    );
    if (!rows[0]) return { ok: false, reason: 'in_progress' };
    await db.query('DELETE FROM stage_logs WHERE owner_id=$1 AND run_id=$2', [OWNER_ID, runId]);
    return { ok: true, run: RunRecordSchema.parse(rows[0]) };
  });
}

export async function countRuns(db: Database): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    'SELECT count(*) AS count FROM runs WHERE owner_id=$1',
    [OWNER_ID],
  );
  return rows[0].count;
}

export async function getRunStats(db: Database): Promise<RunStats> {
  const {
    rows: [row],
  } = await db.query<Record<string, number | null>>(
    `SELECT
         COUNT(*) AS total_runs,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_runs,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
         SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active_runs,
         SUM(CASE WHEN status = 'completed' AND decision = 'Approve' THEN 1 ELSE 0 END) AS approve_count,
         SUM(CASE WHEN status = 'completed' AND decision = 'Flag for review' THEN 1 ELSE 0 END) AS flag_count,
         SUM(CASE WHEN status = 'completed' AND decision = 'Reject' THEN 1 ELSE 0 END) AS reject_count,
         SUM(CASE WHEN status = 'completed' AND decision = 'Request info' THEN 1 ELSE 0 END) AS request_info_count
       FROM runs WHERE owner_id=$1`,
    [OWNER_ID],
  );

  return RunStatsSchema.parse({
    total_runs: row.total_runs,
    completed_runs: row.completed_runs ?? 0,
    failed_runs: row.failed_runs ?? 0,
    active_runs: row.active_runs ?? 0,
    by_decision: {
      Approve: row.approve_count ?? 0,
      'Flag for review': row.flag_count ?? 0,
      Reject: row.reject_count ?? 0,
      'Request info': row.request_info_count ?? 0,
    },
  });
}
