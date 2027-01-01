import { testDatabaseUrl } from './postgres.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExtractedInvoice, NormalisedInvoice, RuleResult } from '@volt/shared';
import { OWNER_ID, openDatabase, type DbPool } from '../db/connection.js';
import { getCachedExtraction, putCachedExtraction } from '../db/extraction-cache.repo.js';
import { runMigrations } from '../db/migrations.js';
import {
  getPurchaseOrderBillingLedger,
  getPurchaseOrderById,
  getPurchaseOrderWithBalanceById,
  insertPurchaseOrderIfAbsent,
  listPurchaseOrders,
  listPurchaseOrdersWithBalances,
} from '../db/purchase-orders.repo.js';
import {
  countRuns,
  createRun,
  createRunsBatch,
  findDuplicateCandidates,
  getRunById,
  getRunDetailById,
  getRunStats,
  listRuns,
  updateRun,
} from '../db/runs.repo.js';
import { DEFAULT_SETTINGS } from '../db/seed-data.js';
import {
  resetDemoData,
  seedHistoryRunsIfEmpty,
  seedReferenceData,
} from '../db/seed.js';
import { getAllSettings, restoreDefaultSettings, upsertSettings } from '../db/settings.repo.js';
import {
  completeStageLog,
  listStageLogsByRunId,
  markRemainingStagesSkipped,
  upsertStageRunning,
} from '../db/stage-logs.repo.js';
import { getVendorById, listVendors } from '../db/vendors.repo.js';

function createSampleExtractedInvoice(overrides: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return {
    vendor_name: { value: 'Summit Cloud Infrastructure Ltd', found: true, confidence: 0.98 },
    vendor_address: { value: '100 Market St, San Francisco, CA', found: true, confidence: 0.94 },
    vendor_tax_id: { value: '63-9184720', found: true, confidence: 0.97 },
    invoice_number: { value: 'INV-4001', found: true, confidence: 0.99 },
    invoice_date: { value: '2026-10-15', found: true, confidence: 0.99 },
    due_date: { value: '2026-11-14', found: true, confidence: 0.95 },
    currency: { value: 'USD', found: true, confidence: 0.99 },
    subtotal: { value: 4000, found: true, confidence: 0.99 },
    tax_amount: { value: 0, found: true, confidence: 0.99 },
    tax_rate: { value: 0, found: true, confidence: 0.99 },
    total: { value: 4000, found: true, confidence: 0.99 },
    po_references: ['PO-2026-1004'],
    line_items: [
      {
        description: 'Managed Compute Node Allocation',
        quantity: 40,
        unit_price: 100,
        amount: 4000,
      },
    ],
    consistency_evidence: [],
    ...overrides,
  };
}

function createSampleNormalisedInvoice(extracted: ExtractedInvoice): NormalisedInvoice {
  return {
    ...extracted,
    subtotal_cents: 400_000,
    tax_cents: 0,
    total_cents: 400_000,
    line_items: extracted.line_items.map((item) => ({
      ...item,
      description_norm: item.description.toLowerCase(),
      unit_price_e4: item.unit_price !== null ? Math.round(item.unit_price * 10_000) : null,
      amount_cents: Math.round(item.amount * 100),
    })),
    vendor_name_norm: 'summit cloud infrastructure',
    vendor_tax_id_norm: '639184720',
    invoice_number_norm: 'INV4001',
    po_reference_norm: 'PO-2026-1004',
    po_references_norm: ['PO-2026-1004'],
    currency_iso: 'USD',
    invoice_date_iso: '2026-10-15',
    invoice_date_ambiguous: false,
    due_date_iso: '2026-11-14',
    due_date_ambiguous: false,
    notes: [],
    consistency_findings: [],
  };
}

describe('Database migrations, repositories, and seed data', () => {
  const tempDirs: string[] = [];
  const dbs: DbPool[] = [];

  async function createIsolatedDb(): Promise<{ db: DbPool; tempDir: string }> {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'volt-phase1-'));
    tempDirs.push(tempDir);
    const db = openDatabase(await testDatabaseUrl());
    dbs.push(db);
    return { db, tempDir };
  }

  afterEach(async () => {
    for (const db of dbs.splice(0)) {
      await db.end();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M1 rolls back both PDFs and runs on a duplicate batch ID', async () => {
    const { db } = await createIsolatedDb();
    expect(await runMigrations(db)).toEqual(['001_postgres']);
    expect(await runMigrations(db)).toEqual([]);
    const input = {
      id: 'duplicate',
      origin: 'upload' as const,
      file_name: 'a.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
    };
    await expect(createRunsBatch(db, [input, input])).rejects.toMatchObject({ code: '23505' });
    expect(await countRuns(db)).toBe(0);
    expect(
      (await db.query<{ n: number }>('SELECT count(*) AS n FROM uploaded_files')).rows[0].n,
    ).toBe(0);
  });

  it('runs migrations idempotently and enforces schema constraints and foreign keys', async () => {
    const { db } = await createIsolatedDb();

    const first = await Promise.all([runMigrations(db), runMigrations(db)]);
    expect(first.flat()).toEqual(['001_postgres']);
    const tables = await db.query<{ tablename: string }>(
      'SELECT tablename FROM pg_tables WHERE schemaname=current_schema()',
    );
    expect(tables.rows.map((row) => row.tablename).sort()).toEqual([
      '_migrations',
      'extraction_cache',
      'purchase_orders',
      'runs',
      'settings',
      'stage_logs',
      'uploaded_files',
      'vendors',
    ]);
    const indexes = await db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND indexname LIKE 'idx_%'",
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'idx_po_status',
        'idx_po_vendor_id',
        'idx_runs_created_at',
        'idx_runs_decision',
        'idx_runs_invoice_number_norm',
        'idx_runs_po_id',
        'idx_runs_status',
        'idx_runs_vendor_id',
        'idx_runs_vendor_name_norm',
        'idx_stage_logs_run_id',
        'idx_vendors_status',
        'idx_files_hash',
        'idx_runs_file',
        'idx_po_file',
        'idx_runs_duplicates',
      ]),
    );
    await seedReferenceData(db);
    expect(await runMigrations(db)).toEqual([]);
    expect(await listVendors(db)).toHaveLength(13);
    await expect(
      db.query("UPDATE vendors SET status='suspended' WHERE owner_id=$1", [OWNER_ID]),
    ).rejects.toMatchObject({ code: '23514' });
    for (const assignment of ["valid_until='1900-01-01'", 'tax_cents=-1', "currency='EUR'"]) {
      await expect(
        db.query(`UPDATE purchase_orders SET ${assignment} WHERE owner_id=$1`, [OWNER_ID]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      db.query("UPDATE purchase_orders SET vendor_id='missing' WHERE owner_id=$1", [OWNER_ID]),
    ).rejects.toMatchObject({ code: '23503' });
    const run = await createRun(db, {
      id: 'constraint',
      origin: 'upload',
      file_name: 'inv.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
    });
    for (const assignment of [
      "status='pending'",
      "origin='email'",
      "decision='Maybe'",
      'risk_score=101',
      "reviewer_decision='pending'",
    ]) {
      await expect(
        db.query(`UPDATE runs SET ${assignment} WHERE owner_id=$1`, [OWNER_ID]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    for (const assignment of [
      "vendor_id='missing'",
      "po_id='missing'",
      'owner_id=gen_random_uuid()',
    ]) {
      await expect(
        db.query(`UPDATE runs SET ${assignment} WHERE owner_id=$1`, [OWNER_ID]),
      ).rejects.toMatchObject({ code: '23503' });
    }
    for (const assignment of [
      "mime_type='text/plain'",
      "sha256='bad'",
      'size_bytes=0',
      'size_bytes=1',
      "size_bytes=10485761,content=repeat('x',10485761)::bytea",
    ]) {
      await expect(
        db.query(`UPDATE uploaded_files SET ${assignment} WHERE owner_id=$1`, [OWNER_ID]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      db.query('DELETE FROM uploaded_files WHERE owner_id=$1 AND id=$2', [
        OWNER_ID,
        run.uploaded_file_id,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    await upsertStageRunning(db, run.id, 'intake', null, new Date().toISOString());
    await expect(
      db.query(
        `INSERT INTO stage_logs(owner_id,run_id,stage,status,started_at)
      VALUES ($1,$2,'intake','running',now())`,
        [OWNER_ID, run.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(db.query('DELETE FROM runs WHERE owner_id=$1', [OWNER_ID])).rejects.toMatchObject({
      code: '23503',
    });
    expect(await listStageLogsByRunId(db, run.id)).toHaveLength(1);
  });

  it('seeds vendors, POs, and all 10 settings idempotently with spec scenario isolation', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);

    const firstSeed = await seedReferenceData(db);
    expect(firstSeed).toEqual({
      vendorsInserted: 13,
      purchaseOrdersInserted: 13,
      settingsInserted: 10,
    });

    const secondSeed = await seedReferenceData(db);
    expect(secondSeed).toEqual({
      vendorsInserted: 0,
      purchaseOrdersInserted: 0,
      settingsInserted: 0,
    });

    expect(await listVendors(db)).toHaveLength(13);
    expect(await listPurchaseOrders(db)).toHaveLength(13);
    expect(await getAllSettings(db)).toEqual(DEFAULT_SETTINGS);

    // Cross-check key spec scenario and reference records.
    expect((await getVendorById(db, 'VND008'))?.status).toBe('blocked');
    expect((await getVendorById(db, 'VND009'))?.tax_id).toBeNull();
    expect((await getPurchaseOrderById(db, 'PO-2026-1001'))?.vendor_id).toBe('VND001');
    expect(await getPurchaseOrderById(db, 'PO-2026-1004')).toMatchObject({
      vendor_id: 'VND004',
      total_cents: 1_000_000,
      tax_cents: 0,
      status: 'open',
    });
    expect((await getPurchaseOrderById(db, 'PO-2026-1005'))?.vendor_id).toBe('VND006'); // Scenario 6 Vendor F
    expect((await getPurchaseOrderById(db, 'PO-2026-1006'))?.vendor_id).toBe('VND005'); // Scenario 7 Vendor E
    expect((await getPurchaseOrderById(db, 'PO-2026-1007'))?.vendor_id).toBe('VND007'); // Scenario 8 Vendor G
    expect((await getPurchaseOrderById(db, 'PO-2026-1008'))?.status).toBe('closed');
    expect((await getPurchaseOrderById(db, 'PO-2026-1009'))?.valid_until).toBe('2025-12-31');
    expect(await countRuns(db)).toBe(0);

    // Modifying an existing setting must survive re-seeding without duplicates.
    await upsertSettings(db, { tolerance_bps: 450 });
    expect(await seedReferenceData(db)).toEqual({
      vendorsInserted: 0,
      purchaseOrdersInserted: 0,
      settingsInserted: 0,
    });
    expect((await getAllSettings(db)).tolerance_bps).toBe(450);
    expect(await listVendors(db)).toHaveLength(13);
    expect(await listPurchaseOrders(db)).toHaveLength(13);
  });

  it('computes PO billing strictly from completed qualifying runs and preserves negative balances', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    const addRun = async (
      id: string,
      opts: {
        status: 'queued' | 'running' | 'completed' | 'failed';
        decision: 'Approve' | 'Flag for review' | 'Reject' | 'Request info' | null;
        reviewerDecision: 'approved' | 'rejected' | null;
        amountCents: number;
        quantity: number;
      },
    ): Promise<void> => {
      await createRun(db, {
        id,
        origin: 'upload',
        file_name: `${id}.pdf`,
        content: Buffer.from('%PDF-1.4'),
        settings_snapshot: DEFAULT_SETTINGS,
        created_at: `2026-11-01T00:00:0${Number(id.slice(-1)) || 0}Z`,
      });
      await updateRun(db, id, {
        status: opts.status,
        vendor_id: 'VND004',
        vendor_name_norm: 'summit cloud infrastructure',
        po_id: 'PO-2026-1004',
        invoice_number_norm: `INV-${id}`,
        invoice_date: '2026-11-01',
        invoice_total_cents: opts.amountCents,
        decision: opts.decision,
        reviewer_decision: opts.reviewerDecision,
        billed_lines: [
          { po_line_number: 1, quantity: opts.quantity, amount_cents: opts.amountCents },
        ],
        completed_at: opts.status === 'completed' ? '2026-11-01T00:01:00.000Z' : null,
      });
    };

    // Qualifies: completed Approve (unreviewed) -> +400_000, +40 units
    await addRun('run-1', { status: 'completed', decision: 'Approve', reviewerDecision: null, amountCents: 400_000, quantity: 40 });
    // Qualifies: completed Approve + reviewer approved -> +350_000, +35 units
    await addRun('run-2', { status: 'completed', decision: 'Approve', reviewerDecision: 'approved', amountCents: 350_000, quantity: 35 });
    // Excludes: completed Approve + reviewer rejected
    await addRun('run-3', { status: 'completed', decision: 'Approve', reviewerDecision: 'rejected', amountCents: 100_000, quantity: 10 });
    // Excludes: completed Flag for review (unreviewed)
    await addRun('run-4', { status: 'completed', decision: 'Flag for review', reviewerDecision: null, amountCents: 100_000, quantity: 10 });
    // Qualifies: completed Flag for review + reviewer approved -> +300_000, +30 units (pushes total to 1,050,000 -> -50,000 remaining!)
    await addRun('run-5', { status: 'completed', decision: 'Flag for review', reviewerDecision: 'approved', amountCents: 300_000, quantity: 30 });
    // Excludes: Reject (even if reviewer_decision = 'approved')
    await addRun('run-6', { status: 'completed', decision: 'Reject', reviewerDecision: 'approved', amountCents: 50_000, quantity: 5 });
    // Excludes: Request info (even if reviewer_decision = 'approved')
    await addRun('run-7', { status: 'completed', decision: 'Request info', reviewerDecision: 'approved', amountCents: 50_000, quantity: 5 });
    // Excludes: failed / queued / running
    await addRun('run-8', { status: 'failed', decision: 'Approve', reviewerDecision: null, amountCents: 50_000, quantity: 5 });
    await addRun('run-9', { status: 'queued', decision: null, reviewerDecision: null, amountCents: 50_000, quantity: 5 });
    await addRun('run-0', { status: 'running', decision: null, reviewerDecision: null, amountCents: 50_000, quantity: 5 });

    const ledger = await getPurchaseOrderBillingLedger(db, 'PO-2026-1004');
    expect(ledger.entries.map((e) => e.run_id)).toEqual(['run-1', 'run-2', 'run-5']);
    expect(ledger.billed_total_cents).toBe(1_050_000);
    expect(ledger.billed_quantity_by_line).toEqual({ 1: 105 });

    const poWithBalance = await getPurchaseOrderWithBalanceById(db, 'PO-2026-1004');
    expect(poWithBalance).not.toBeNull();
    expect(poWithBalance?.billed_cents).toBe(1_050_000);
    expect(poWithBalance?.remaining_balance_cents).toBe(-50_000);
    expect(poWithBalance?.line_balances[0]?.billed_quantity).toBe(105);
    expect(poWithBalance?.line_balances[0]?.remaining_quantity).toBe(-5);

    const allWithBalances = await listPurchaseOrdersWithBalances(db);
    expect(allWithBalances).toHaveLength(13);
  });

  it('handles excludeRunId, Flag-for-review rejected, null line quantities, and Scenario 1+5 on PO-2026-1001', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    // Scenario 1 (Approve) on PO-2026-1001
    await createRun(db, {
      id: 's1-run',
      origin: 'sample',
      file_name: 'scenario-1.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-01T10:00:00.000Z',
    });
    await updateRun(db, 's1-run', {
      status: 'completed',
      vendor_id: 'VND001',
      vendor_name_norm: 'northstar industrial supply',
      po_id: 'PO-2026-1001',
      invoice_number_norm: 'NS1001',
      invoice_date: '2026-10-15',
      invoice_total_cents: 216_000,
      decision: 'Approve',
      billed_lines: [
        { po_line_number: 1, quantity: 10, amount_cents: 120_000 },
        { po_line_number: 2, quantity: 20, amount_cents: 80_000 },
      ],
      completed_at: '2026-11-01T10:00:05.000Z',
    });

    // Scenario 5 (Reject duplicate resubmission) deliberately sharing Vendor A / PO-2026-1001
    await createRun(db, {
      id: 's5-run',
      origin: 'sample',
      file_name: 'scenario-5.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-01T10:05:00.000Z',
    });
    await updateRun(db, 's5-run', {
      status: 'completed',
      vendor_id: 'VND001',
      vendor_name_norm: 'northstar industrial supply',
      po_id: 'PO-2026-1001',
      invoice_number_norm: 'NS1001',
      invoice_date: '2026-10-15',
      invoice_total_cents: 216_000,
      decision: 'Reject',
      billed_lines: [
        { po_line_number: 1, quantity: 10, amount_cents: 120_000 },
        { po_line_number: 2, quantity: 20, amount_cents: 80_000 },
      ],
      completed_at: '2026-11-01T10:05:05.000Z',
    });

    // Flag for review + reviewer_decision = 'rejected' on PO-2026-1001 must not consume budget
    await createRun(db, {
      id: 'flag-rejected-run',
      origin: 'upload',
      file_name: 'flag-rejected.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-01T10:10:00.000Z',
    });
    await updateRun(db, 'flag-rejected-run', {
      status: 'completed',
      vendor_id: 'VND001',
      po_id: 'PO-2026-1001',
      invoice_number_norm: 'NS1002',
      invoice_total_cents: 50_000,
      decision: 'Flag for review',
      reviewer_decision: 'rejected',
      billed_lines: [{ po_line_number: 1, quantity: 5, amount_cents: 50_000 }],
      completed_at: '2026-11-01T10:10:05.000Z',
    });

    const po1001 = await getPurchaseOrderWithBalanceById(db, 'PO-2026-1001');
    expect(po1001?.billed_cents).toBe(216_000);
    expect(po1001?.remaining_balance_cents).toBe(0);
    expect(po1001?.line_balances[0]?.billed_quantity).toBe(10);
    expect(po1001?.line_balances[1]?.billed_quantity).toBe(20);

    // excludeRunId excludes the current run when computing prior PO ledger
    const excludedLedger = await getPurchaseOrderBillingLedger(db, 'PO-2026-1001', 's1-run');
    expect(excludedLedger.entries).toHaveLength(0);
    expect(excludedLedger.billed_total_cents).toBe(0);
    expect(excludedLedger.billed_quantity_by_line).toEqual({});

    // Qualifying run with billed_lines containing quantity: null sums amount_cents without altering quantity
    await createRun(db, {
      id: 'null-qty-run',
      origin: 'upload',
      file_name: 'null-qty.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-01T10:15:00.000Z',
    });
    await updateRun(db, 'null-qty-run', {
      status: 'completed',
      vendor_id: 'VND004',
      po_id: 'PO-2026-1004',
      invoice_number_norm: 'SC400',
      invoice_total_cents: 25_000,
      decision: 'Approve',
      billed_lines: [{ po_line_number: 1, quantity: null, amount_cents: 25_000 }],
      completed_at: '2026-11-01T10:15:05.000Z',
    });

    const ledger1004 = await getPurchaseOrderBillingLedger(db, 'PO-2026-1004');
    expect(ledger1004.billed_total_cents).toBe(25_000);
    expect(ledger1004.billed_quantity_by_line).toEqual({});
  });

  it('selects duplicate candidates according to spec.md Option 1', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    const makeRun = async (
      id: string,
      status: 'queued' | 'running' | 'completed' | 'failed',
      decision: 'Approve' | 'Flag for review' | 'Reject' | 'Request info' | null,
      reviewerDecision: 'approved' | 'rejected' | null,
    ): Promise<void> => {
      await createRun(db, {
        id,
        origin: 'upload',
        file_name: `${id}.pdf`,
        content: Buffer.from('%PDF-1.4'),
        settings_snapshot: DEFAULT_SETTINGS,
        created_at: `2026-11-02T00:00:0${Number(id.slice(-1)) || 0}Z`,
      });
      await updateRun(db, id, {
        status,
        decision,
        reviewer_decision: reviewerDecision,
        invoice_number_norm: `INV-${id}`,
      });
    };

    await makeRun('dup-1', 'completed', 'Approve', null);
    await makeRun('dup-2', 'completed', 'Flag for review', null);
    await makeRun('dup-3', 'completed', 'Reject', null);
    await makeRun('dup-4', 'completed', 'Request info', null);
    await makeRun('dup-5', 'completed', 'Request info', 'rejected');
    await makeRun('dup-6', 'failed', null, null);
    await makeRun('dup-7', 'failed', null, 'rejected');
    await makeRun('dup-8', 'queued', null, null);
    await makeRun('dup-9', 'running', null, null);
    await makeRun('dup-current', 'running', null, null);

    const candidates = (await findDuplicateCandidates(db, 'dup-current')).map((r) => r.id);
    expect(new Set(candidates)).toEqual(
      new Set(['dup-1', 'dup-2', 'dup-3', 'dup-5', 'dup-7']),
    );
    expect(candidates).not.toContain('dup-4');
    expect(candidates).not.toContain('dup-6');
    expect(candidates).not.toContain('dup-8');
    expect(candidates).not.toContain('dup-9');
    expect(candidates).not.toContain('dup-current');
  });

  it('persists RunDetail with extracted/normalised/rules audit logs, extraction cache, and settings', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    const extracted = createSampleExtractedInvoice();
    const normalised = createSampleNormalisedInvoice(extracted);
    const rules: RuleResult[] = [
      {
        id: 'required_fields',
        name: 'Required Fields',
        status: 'pass',
        severity: 'low',
        detail: 'All required fields present',
      },
    ];

    await putCachedExtraction(db, {
      file_hash: 'a'.repeat(64),
      extraction_version: 'v1',
      model: 'gemini-3.5-flash-lite',
      extracted_json: extracted,
      created_at: '2026-11-10T10:00:00.000Z',
    });
    expect((await getCachedExtraction(db, 'a'.repeat(64), 'v1'))?.extracted_json.invoice_number.value).toBe('INV-4001');
    expect(await getCachedExtraction(db, 'a'.repeat(64), 'v2')).toBeNull();

    await createRun(db, {
      id: 'run-detail-1',
      origin: 'sample',
      file_name: 'scenario-4a.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-10T10:00:00.000Z',
    });

    await upsertStageRunning(db, 'run-detail-1', 'extraction', { file_hash: 'a'.repeat(64) }, '2026-11-10T10:00:01.000Z');
    await completeStageLog(db, {
      runId: 'run-detail-1',
      stage: 'extraction',
      status: 'success',
      output: { invoice: extracted, cached: true },
      error: null,
      endedAt: '2026-11-10T10:00:02.000Z',
      durationMs: 1000,
    });

    await upsertStageRunning(db, 'run-detail-1', 'normalisation', {}, '2026-11-10T10:00:02.000Z');
    await completeStageLog(db, {
      runId: 'run-detail-1',
      stage: 'normalisation',
      status: 'success',
      output: { normalised },
      error: null,
      endedAt: '2026-11-10T10:00:02.100Z',
      durationMs: 100,
    });

    await upsertStageRunning(db, 'run-detail-1', 'vendor_check', {}, '2026-11-10T10:00:02.100Z');
    await completeStageLog(db, {
      runId: 'run-detail-1',
      stage: 'vendor_check',
      status: 'success',
      output: { outcome: 'exact_or_alias_match', vendor_id: 'VND004' },
      error: null,
      endedAt: '2026-11-10T10:00:02.200Z',
      durationMs: 100,
    });

    await upsertStageRunning(db, 'run-detail-1', 'po_match', {}, '2026-11-10T10:00:02.200Z');
    await completeStageLog(db, {
      runId: 'run-detail-1',
      stage: 'po_match',
      status: 'success',
      output: { outcome: 'found', po_id: 'PO-2026-1004' },
      error: null,
      endedAt: '2026-11-10T10:00:02.300Z',
      durationMs: 100,
    });

    await upsertStageRunning(db, 'run-detail-1', 'rules', {}, '2026-11-10T10:00:02.300Z');
    await completeStageLog(db, {
      runId: 'run-detail-1',
      stage: 'rules',
      status: 'success',
      output: { rules },
      error: null,
      endedAt: '2026-11-10T10:00:02.400Z',
      durationMs: 100,
    });

    await markRemainingStagesSkipped(db, 'run-detail-1', ['explanation'], '2026-11-10T10:00:02.500Z');

    await updateRun(db, 'run-detail-1', {
      status: 'completed',
      vendor_id: 'VND004',
      vendor_name_norm: 'summit cloud infrastructure',
      po_id: 'PO-2026-1004',
      invoice_number_norm: 'INV4001',
      invoice_date: '2026-10-15',
      invoice_total_cents: 400_000,
      decision: 'Approve',
      risk_score: 0,
      decision_reasons: [],
      billed_lines: [{ po_line_number: 1, quantity: 40, amount_cents: 400_000 }],
      explanation: 'Approved against PO-2026-1004.',
      completed_at: '2026-11-10T10:00:03.000Z',
    });

    const detail = await getRunDetailById(db, 'run-detail-1');
    expect(detail).not.toBeNull();
    expect(detail?.extracted?.invoice_number.value).toBe('INV-4001');
    expect(detail?.normalised?.total_cents).toBe(400_000);
    expect(detail?.vendor_match?.vendor_id).toBe('VND004');
    expect(detail?.po_match?.po_id).toBe('PO-2026-1004');
    expect(detail?.rules).toHaveLength(1);
    expect(detail?.stage_logs.at(-1)?.status).toBe('skipped');

    const listed = await listRuns(db, { decision: 'Approve', search: 'INV4001' });
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.id).toBe('run-detail-1');

    const stats = await getRunStats(db);
    expect(stats.total_runs).toBe(1);
    expect(stats.by_decision.Approve).toBe(1);

    const updatedSettings = await upsertSettings(db, { tolerance_bps: 350 });
    expect(updatedSettings.tolerance_bps).toBe(350);
    const restored = await restoreDefaultSettings(db);
    expect(restored.tolerance_bps).toBe(200);
  });

  it('defers missing history files safely and executes resetDemoData cleanly when seed files exist', async () => {
    const { db, tempDir } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    // 1. Missing seed_runs.json -> inserts nothing.
    expect(
      await seedHistoryRunsIfEmpty(db, {
        seedRunsPath: path.join(tempDir, 'nonexistent.json'),
      }),
    ).toEqual({ inserted: 0, skippedReason: 'seed_file_missing' });

    // 2. seed_runs.json pointing to missing PDF -> inserts nothing.
    const seedJsonPath = path.join(tempDir, 'seed_runs.json');
    const historyPdfPath = path.join(tempDir, 'history-sample.pdf');
    writeFileSync(
      seedJsonPath,
      JSON.stringify([
        {
          id: 'seed-hist-1',
          status: 'completed',
          origin: 'seed',
          file_name: 'history-sample.pdf',
          file_path: historyPdfPath,
          file_hash: 'hash-hist-1',
          vendor_id: 'VND101',
          vendor_name_norm: 'meridian janitorial partners',
          po_id: 'PO-2026-2001',
          invoice_number_norm: 'HIST001',
          invoice_date: '2026-10-01',
          invoice_total_cents: 50_000,
          decision: 'Approve',
          risk_score: 0,
          decision_reasons: [],
          billed_lines: [{ po_line_number: 1, quantity: 2, amount_cents: 50_000 }],
          explanation: 'Pre-warmed history seed run.',
          vendor_email_draft: null,
          reviewer_decision: null,
          reviewer_note: null,
          reviewed_at: null,
          settings_snapshot: DEFAULT_SETTINGS,
          error_message: null,
          created_at: '2026-10-01T12:00:00.000Z',
          completed_at: '2026-10-01T12:00:05.000Z',
          stage_logs: [
            {
              stage: 'intake',
              status: 'success',
              input: { file_name: 'history-sample.pdf' },
              output: { ok: true },
              error: null,
              started_at: '2026-10-01T12:00:00.000Z',
              ended_at: '2026-10-01T12:00:01.000Z',
              duration_ms: 1000,
            },
          ],
        },
      ]),
      'utf8',
    );

    expect(await seedHistoryRunsIfEmpty(db, { seedRunsPath: seedJsonPath })).toEqual({
      inserted: 0,
      skippedReason: 'missing_pdf_files',
    });
    expect(await countRuns(db)).toBe(0);

    // 3. Once static PDF exists, seedHistoryRunsIfEmpty inserts transactionally and skips on non-empty runs.
    writeFileSync(historyPdfPath, '%PDF-1.4\n', 'utf8');
    expect(await seedHistoryRunsIfEmpty(db, { seedRunsPath: seedJsonPath })).toEqual({
      inserted: 1,
      skippedReason: null,
    });
    expect(await countRuns(db)).toBe(1);
    expect(await listStageLogsByRunId(db, 'seed-hist-1')).toHaveLength(1);
    expect(await seedHistoryRunsIfEmpty(db, { seedRunsPath: seedJsonPath })).toEqual({
      inserted: 0,
      skippedReason: 'runs_not_empty',
    });

    // 4. Add a user run with stage logs + extraction cache + modified setting, then verify resetDemoData.
    await putCachedExtraction(db, {
      file_hash: 'b'.repeat(64),
      extraction_version: 'v1',
      model: 'gemini-3.5-flash-lite',
      extracted_json: createSampleExtractedInvoice(),
      created_at: '2026-11-10T00:00:00.000Z',
    });
    await upsertSettings(db, { duplicate_window_days: 30 });
    await createRun(db, {
      id: 'user-run-1',
      origin: 'upload',
      file_name: 'upload.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
    });
    await upsertStageRunning(db, 'user-run-1', 'intake', { file_name: 'upload.pdf' }, '2026-11-10T00:00:00.000Z');
    await completeStageLog(db, {
      runId: 'user-run-1',
      stage: 'intake',
      status: 'success',
      output: { pages: 1 },
      error: null,
      endedAt: '2026-11-10T00:00:01.000Z',
      durationMs: 1000,
    });
    expect(await countRuns(db)).toBe(2);
    expect(await listStageLogsByRunId(db, 'user-run-1')).toHaveLength(1);

    const resetResult = await resetDemoData(db, { seedRunsPath: seedJsonPath });
    expect(resetResult).toEqual({ inserted: 1, skippedReason: null, filesDeleted: 2 });
    expect(await countRuns(db)).toBe(1);
    expect(await getRunById(db, 'user-run-1')).toBeNull();
    expect(await listStageLogsByRunId(db, 'user-run-1')).toHaveLength(0);
    expect(await listStageLogsByRunId(db, 'seed-hist-1')).toHaveLength(1);
    expect((await getAllSettings(db)).duplicate_window_days).toBe(7);
    expect(await getCachedExtraction(db, 'b'.repeat(64), 'v1')).not.toBeNull();
    expect(await listVendors(db)).toHaveLength(13);
    expect(await listPurchaseOrders(db)).toHaveLength(13);
  });

  it('rolls back resetDemoData completely if history insertion fails mid-transaction', async () => {
    const { db, tempDir } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    await upsertSettings(db, { tolerance_bps: 375 });
    await createRun(db, {
      id: 'existing-run-1',
      origin: 'upload',
      file_name: 'existing.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-15T00:00:00.000Z',
    });
    await upsertStageRunning(
      db,
      'existing-run-1',
      'intake',
      { file_name: 'existing.pdf' },
      '2026-11-15T00:00:01.000Z',
    );
    await completeStageLog(db, {
      runId: 'existing-run-1',
      stage: 'intake',
      status: 'success',
      output: { pages: 2 },
      error: null,
      endedAt: '2026-11-15T00:00:02.000Z',
      durationMs: 1000,
    });

    const historyPdfPath = path.join(tempDir, 'history-sample.pdf');
    writeFileSync(historyPdfPath, '%PDF-1.4\n', 'utf8');

    const badSeedJsonPath = path.join(tempDir, 'bad_seed_runs.json');
    writeFileSync(
      badSeedJsonPath,
      JSON.stringify([
        {
          id: 'seed-ok-1',
          status: 'completed',
          origin: 'seed',
          file_name: 'history-sample.pdf',
          file_path: historyPdfPath,
          file_hash: 'hash-ok',
          vendor_id: 'VND101',
          vendor_name_norm: 'meridian janitorial partners',
          po_id: 'PO-2026-2001',
          invoice_number_norm: 'HIST001',
          invoice_date: '2026-10-01',
          invoice_total_cents: 50_000,
          decision: 'Approve',
          risk_score: 0,
          decision_reasons: [],
          billed_lines: [{ po_line_number: 1, quantity: 2, amount_cents: 50_000 }],
          explanation: 'First valid seed row.',
          vendor_email_draft: null,
          reviewer_decision: null,
          reviewer_note: null,
          reviewed_at: null,
          settings_snapshot: DEFAULT_SETTINGS,
          error_message: null,
          created_at: '2026-10-01T12:00:00.000Z',
          completed_at: '2026-10-01T12:00:05.000Z',
          stage_logs: [
            {
              stage: 'intake',
              status: 'success',
              input: {},
              output: {},
              error: null,
              started_at: '2026-10-01T12:00:00.000Z',
              ended_at: '2026-10-01T12:00:01.000Z',
              duration_ms: 1000,
            },
          ],
        },
        {
          id: 'seed-fail-fk',
          status: 'completed',
          origin: 'seed',
          file_name: 'history-sample.pdf',
          file_path: historyPdfPath,
          file_hash: 'hash-fail',
          vendor_id: 'VND-DOES-NOT-EXIST',
          vendor_name_norm: 'missing vendor',
          po_id: null,
          invoice_number_norm: 'HIST002',
          invoice_date: '2026-10-02',
          invoice_total_cents: 50_000,
          decision: 'Approve',
          risk_score: 0,
          decision_reasons: [],
          billed_lines: null,
          explanation: 'Triggers FK constraint failure mid-transaction.',
          vendor_email_draft: null,
          reviewer_decision: null,
          reviewer_note: null,
          reviewed_at: null,
          settings_snapshot: DEFAULT_SETTINGS,
          error_message: null,
          created_at: '2026-10-02T12:00:00.000Z',
          completed_at: '2026-10-02T12:00:05.000Z',
          stage_logs: [],
        },
      ]),
      'utf8',
    );

    await expect(resetDemoData(db, { seedRunsPath: badSeedJsonPath })).rejects.toMatchObject({code:'23503'});

    // Entire reset transaction must have rolled back atomically.
    expect(await countRuns(db)).toBe(1);
    expect(await getRunById(db, 'existing-run-1')).not.toBeNull();
    expect(await listStageLogsByRunId(db, 'existing-run-1')).toHaveLength(1);
    expect(await getRunById(db, 'seed-ok-1')).toBeNull();
    expect(await listStageLogsByRunId(db, 'seed-ok-1')).toHaveLength(0);
    expect((await getAllSettings(db)).tolerance_bps).toBe(375);
  });

  it('escapes %, _, and \\ literally in PostgreSQL LIKE vendor and search filters', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    await createRun(db, {
      id: 'run-wildcard-match',
      origin: 'upload',
      file_name: '100%_final\\inv.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T11:00:00.000Z',
    });
    await updateRun(db, 'run-wildcard-match', {
      vendor_name_norm: 'northstar_100% supply\\invoice',
      invoice_number_norm: 'INV_50%',
      po_id: 'PO-2026-1001',
    });

    await createRun(db, {
      id: 'run-ordinary',
      origin: 'upload',
      file_name: 'ordinary.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T11:01:00.000Z',
    });
    await updateRun(db, 'run-ordinary', {
      vendor_name_norm: 'ordinary vendor',
      invoice_number_norm: 'INV999',
      po_id: 'PO-2026-1002',
    });

    // Searching '%' or '_' should match only literal wildcard entries, not every row
    expect((await listRuns(db, { search: '100%' })).items.map((r) => r.id)).toEqual(['run-wildcard-match']);
    expect((await listRuns(db, { search: 'inv_50%' })).items.map((r) => r.id)).toEqual(['run-wildcard-match']);
    expect((await listRuns(db, { search: '\\inv' })).items.map((r) => r.id)).toEqual(['run-wildcard-match']);
    expect((await listRuns(db, { search: '____' })).items).toHaveLength(0);
    expect((await listRuns(db, { vendor: '100%' })).items.map((r) => r.id)).toEqual(['run-wildcard-match']);
    expect((await listRuns(db, { vendor: '____' })).items).toHaveLength(0);
  });

  it('aggregates fractional PO billed and remaining quantities without IEEE-754 drift', async () => {
    const { db } = await createIsolatedDb();
    await runMigrations(db);
    await seedReferenceData(db);

    await insertPurchaseOrderIfAbsent(db, {
      id: 'PO-2026-FRAC',
      vendor_id: 'VND001',
      currency: 'USD',
      line_items: [
        {
          line_number: 1,
          description: 'Precision foil',
          quantity: 0.3,
          unit_price_e4: 1_000_000,
          amount_cents: 3000,
        },
      ],
      subtotal_cents: 3000,
      tax_cents: 0,
      total_cents: 3000,
      valid_from: '2026-01-01',
      valid_until: '2026-12-31',
      status: 'open',
      created_at: '2026-11-29T10:00:00.000Z',
    });

    for (const runId of ['run-frac-1', 'run-frac-2', 'run-frac-3']) {
      await createRun(db, {
        id: runId,
        origin: 'upload',
        file_name: `${runId}.pdf`,
        content: Buffer.from('%PDF-1.4'),
        settings_snapshot: DEFAULT_SETTINGS,
        created_at: '2026-11-29T11:00:00.000Z',
      });
      await updateRun(db, runId, {
        status: 'completed',
        decision: 'Approve',
        po_id: 'PO-2026-FRAC',
        invoice_number_norm: runId.toUpperCase(),
        invoice_total_cents: 1000,
        billed_lines: [{ po_line_number: 1, quantity: 0.1, amount_cents: 1000 }],
        completed_at: '2026-11-29T11:01:00.000Z',
      });
    }

    const single = await getPurchaseOrderWithBalanceById(db, 'PO-2026-FRAC');
    expect(single?.billed_cents).toBe(3000);
    expect(single?.remaining_balance_cents).toBe(0);
    expect(single?.line_balances[0]?.billed_quantity).toBe(0.3);
    expect(single?.line_balances[0]?.remaining_quantity).toBe(0);

    const listed = (await listPurchaseOrdersWithBalances(db)).find((p) => p.id === 'PO-2026-FRAC');
    expect(listed?.billed_cents).toBe(3000);
    expect(listed?.remaining_balance_cents).toBe(0);
    expect(listed?.line_balances[0]?.billed_quantity).toBe(0.3);
    expect(listed?.line_balances[0]?.remaining_quantity).toBe(0);
  });
});
