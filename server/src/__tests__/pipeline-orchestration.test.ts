import { testDatabaseUrl } from './postgres.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GroundTruthEntrySchema,
  type ExtractedInvoice,
} from '@volt/shared';
import { loadEnv, REPO_ROOT } from '../config/env.js';
import { openDatabase, type DbPool } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import {
  getPurchaseOrderBillingLedger,
  getPurchaseOrderWithBalanceById,
} from '../db/purchase-orders.repo.js';
import {
  createRun,
  getRunById,
  getRunDetailById,
  getRunStats,
  updateRun,
} from '../db/runs.repo.js';
import { DEFAULT_SETTINGS } from '../db/seed-data.js';
import { seedReferenceData } from '../db/seed.js';
import {
  completeStageLog,
  listStageLogsByRunId,
  upsertStageRunning,
} from '../db/stage-logs.repo.js';
import { PipelineQueue } from '../pipeline/queue.js';
import { INTERRUPTED_RUN_ERROR, recoverInterruptedRuns } from '../pipeline/recovery.js';
import { executePipelineRun } from '../pipeline/runner.js';
import type { GeminiTextClient } from '../services/gemini-client.js';

const FIXED_AS_OF = '2026-11-28';

async function createSyntheticPdf(pageCount: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([400, 400]);
  }
  return Buffer.from(await doc.save());
}

function makeAllMissingExtracted(): ExtractedInvoice {
  return {
    vendor_name: { value: null, found: false, confidence: 0 },
    vendor_address: { value: null, found: false, confidence: 0 },
    vendor_tax_id: { value: null, found: false, confidence: 0 },
    invoice_number: { value: null, found: false, confidence: 0 },
    invoice_date: { value: null, found: false, confidence: 0 },
    due_date: { value: null, found: false, confidence: 0 },
    currency: { value: null, found: false, confidence: 0 },
    subtotal: { value: null, found: false, confidence: 0 },
    tax_amount: { value: null, found: false, confidence: 0 },
    tax_rate: { value: null, found: false, confidence: 0 },
    total: { value: null, found: false, confidence: 0 },
    po_references: [],
    line_items: [],
    consistency_evidence: [],
  };
}

describe('Pipeline orchestration, intake failures, concurrency, and recovery', () => {
  const dbs: DbPool[] = [];

  async function setupTestEnv() {
    const env = loadEnv({
      DATABASE_URL: await testDatabaseUrl(),
      GEMINI_API_KEY: 'test-key',
      GEMINI_MODEL: 'gemini-test-primary',
      GEMINI_FALLBACK_MODEL: 'gemini-test-fallback',
      NODE_ENV: 'test',
    });
    const db = openDatabase(env.databaseUrl);
    dbs.push(db);
    await runMigrations(db);
    await seedReferenceData(db);
    return { env, db };
  }

  afterEach(async () => {
    for (const db of dbs.splice(0)) {
      await db.end();
    }
  });

  it('keeps stage times ordered when the wall clock steps backwards', async () => {
    const { db, env } = await setupTestEnv();
    const run = await createRun(db, {
      id: 'clock-step',
      origin: 'upload',
      file_name: 'blank.pdf',
      content: await createSyntheticPdf(1),
      settings_snapshot: DEFAULT_SETTINGS,
    });
    let timestamp = Date.parse('2026-11-01T12:00:00Z');
    await executePipelineRun(db, run.id, {
      env,
      now: () => new Date(timestamp--).toISOString(),
      geminiClient: {
        generateContent: () => Promise.resolve(JSON.stringify(makeAllMissingExtracted())),
      },
    });
    expect((await getRunById(db, run.id))?.status).toBe('completed');
    const logs = await listStageLogsByRunId(db, run.id);
    expect(logs).toHaveLength(8);
    for (const log of logs) {
      expect(Date.parse(log.ended_at ?? '')).toBeGreaterThanOrEqual(Date.parse(log.started_at));
    }
  });

  it('fails Stage 1 (intake) cleanly and skips downstream stages on empty, bad-magic, corrupt, encrypted, and oversized/over-page PDFs without affecting PO budgets', async () => {
    const { env, db } = await setupTestEnv();

    const overPagePdf = await createSyntheticPdf(DEFAULT_SETTINGS.max_pages + 1);
    const encryptedStub = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt << /Filter /Standard >> >>\n%%EOF',
      'utf8',
    );

    const failureCases = [
      { id: 'fail-empty', fileName: 'empty.pdf', bytes: Buffer.alloc(0) },
      { id: 'fail-magic', fileName: 'not-pdf.pdf', bytes: Buffer.from('NOT_A_PDF_HEADER') },
      { id: 'fail-corrupt', fileName: 'corrupt.pdf', bytes: Buffer.from('%PDF-1.4\ngarbage-xref') },
      { id: 'fail-encrypted', fileName: 'encrypted.pdf', bytes: encryptedStub },
      { id: 'fail-pages', fileName: 'too-many-pages.pdf', bytes: overPagePdf },
    ];

    for (const item of failureCases) {
      if (!item.bytes.length) {
        await expect(createRun(db,{id:item.id,origin:'upload',file_name:item.fileName,content:item.bytes,
          settings_snapshot:DEFAULT_SETTINGS})).rejects.toMatchObject({code:'23514'});
        expect(await getRunById(db,item.id)).toBeNull();
        continue;
      }
      await createRun(db, {
        id: item.id,
        origin: 'upload',
        file_name: item.fileName,
        content: item.bytes,
        settings_snapshot: DEFAULT_SETTINGS,
      });

      await executePipelineRun(db, item.id, { env, asOf: FIXED_AS_OF });

      const failedRun = await getRunById(db, item.id);
      expect(failedRun?.status).toBe('failed');
      expect(failedRun?.decision).toBeNull();
      expect(failedRun?.billed_lines).toBeNull();
      expect(failedRun?.error_message).toBeTruthy();

      const logs = await listStageLogsByRunId(db, item.id);
      expect(logs).toHaveLength(8);
      expect(logs[0]?.stage).toBe('intake');
      expect(logs[0]?.status).toBe('failed');
      for (const downstream of logs.slice(1)) {
        expect(downstream.status).toBe('skipped');
      }
    }

    // No PO balance was consumed by any failed run
    const po1 = await getPurchaseOrderWithBalanceById(db, 'PO-2026-1001');
    expect(po1?.billed_cents).toBe(0);
  });

  it('completes a blank PDF with Request info, turns Gemini extraction failures into Failed runs, and uses explanation fallback without failing completed runs', async () => {
    const { env, db } = await setupTestEnv();

    const valid1PagePdf = await createSyntheticPdf(1);
    const blankPath = valid1PagePdf;

    // 1. Valid blank PDF + Gemini extraction failure -> Run fails at extraction
    await createRun(db, {
      id: 'run-ext-fail',
      origin: 'upload',
      file_name: 'ext-fail.pdf',
      content: blankPath,
      settings_snapshot: DEFAULT_SETTINGS,
    });
    await executePipelineRun(db, 'run-ext-fail', {
      env,
      asOf: FIXED_AS_OF,
      geminiClient: {
        generateContent: () => Promise.reject(new Error('Fatal SDK error')),
      },
    });
    const failedRun = await getRunById(db, 'run-ext-fail');
    expect(failedRun?.status).toBe('failed');
    expect(failedRun?.decision).toBeNull();
    const failedLogs = await listStageLogsByRunId(db, 'run-ext-fail');
    expect(failedLogs.find((l) => l.stage === 'intake')?.status).toBe('success');
    expect(failedLogs.find((l) => l.stage === 'extraction')?.status).toBe('failed');
    expect(failedLogs.find((l) => l.stage === 'decision')?.status).toBe('skipped');

    // 2. Valid blank PDF where extraction succeeds with empty fields -> completed Request info run (even when explanation fails over to fallback)
    const blankOk2Path = Buffer.concat([valid1PagePdf, Buffer.from('\n% blank-2')]);
    await createRun(db, {
      id: 'run-blank-request-info',
      origin: 'upload',
      file_name: 'blank-2.pdf',
      content: blankOk2Path,
      settings_snapshot: DEFAULT_SETTINGS,
    });
    const blankMockClient: GeminiTextClient = {
      generateContent: (req) => {
        if (req.responseMimeType === 'application/json') {
          return Promise.resolve(JSON.stringify(makeAllMissingExtracted()));
        }
        return Promise.reject(new Error('Explanation outage'));
      },
    };
    await executePipelineRun(db, 'run-blank-request-info', {
      env,
      asOf: FIXED_AS_OF,
      geminiClient: blankMockClient,
    });

    const completedBlank = await getRunDetailById(db, 'run-blank-request-info');
    expect(completedBlank?.run.status).toBe('completed');
    expect(completedBlank?.run.decision).toBe('Request info');
    expect(completedBlank?.run.explanation).toContain('Request info');
    expect(completedBlank?.stage_logs).toHaveLength(8);
    expect(completedBlank?.stage_logs.every((l) => l.status === 'success')).toBe(true);
    expect(completedBlank?.extracted).toEqual(makeAllMissingExtracted());
    expect(completedBlank?.normalised).not.toBeNull();
    expect(completedBlank?.rules).toHaveLength(12);
  });

  it('serializes concurrent submissions (4a, 4b, 4c) in FIFO order with concurrency strictly equal to 1', async () => {
    const { env, db } = await setupTestEnv();
    const groundTruthRaw = readFileSync(
      path.join(REPO_ROOT, 'server', 'test-invoices', 'ground_truth.json'),
      'utf8',
    );
    const scenarios = GroundTruthEntrySchema.array().parse(JSON.parse(groundTruthRaw));
    const scenarioById = new Map(scenarios.map((s) => [s.scenario_id, s]));

    let activeCount = 0;
    let maxObservedConcurrency = 0;
    const executionOrder: string[] = [];

    const mockClient: GeminiTextClient = {
      generateContent: async (req) => {
        if (req.responseMimeType !== 'application/json') {
          return 'Deterministic explanation text';
        }
        const parts = req.contents as Array<{ inlineData?: { data: string } }>;
        const pdfBase64 = parts[0]?.inlineData?.data ?? '';
        const matchingScenario = ['4a', '4b', '4c']
          .map((id) => scenarioById.get(id)!)
          .find((entry) => {
            const bytes = readFileSync(
              path.join(REPO_ROOT, 'server', 'test-invoices', entry.file_name),
            );
            return bytes.toString('base64') === pdfBase64;
          });
        await new Promise((r) => setTimeout(r, 15));
        return JSON.stringify(matchingScenario?.expected_extracted);
      },
    };

    const queue = new PipelineQueue(async (runId) => {
      activeCount += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      executionOrder.push(runId);
      try {
        await executePipelineRun(db, runId, {
          env,
          asOf: FIXED_AS_OF,
          geminiClient: mockClient,
        });
      } finally {
        activeCount -= 1;
      }
    });

    for (const id of ['4a', '4b', '4c']) {
      const entry = scenarioById.get(id)!;
      await createRun(db, {
        id: `conc-${id}`,
        origin: 'sample',
        file_name: entry.file_name,
        content: readFileSync(path.join(REPO_ROOT,'server','test-invoices',entry.file_name)),
        settings_snapshot: DEFAULT_SETTINGS,
      });
      expect(queue.enqueue(`conc-${id}`)).toBe(true);
    }

    // Duplicate enqueue of same run ID is ignored cleanly
    expect(queue.enqueue('conc-4b')).toBe(false);

    await queue.waitForIdle();

    expect(maxObservedConcurrency).toBe(1);
    expect(executionOrder).toEqual(['conc-4a', 'conc-4b', 'conc-4c']);
    expect((await getRunById(db, 'conc-4a'))?.decision).toBe('Approve');
    expect((await getRunById(db, 'conc-4b'))?.decision).toBe('Approve');
    expect((await getRunById(db, 'conc-4c'))?.decision).toBe('Flag for review');

    const po1004 = await getPurchaseOrderWithBalanceById(db, 'PO-2026-1004');
    expect(po1004?.billed_cents).toBe(750_000);
    expect(po1004?.remaining_balance_cents).toBe(250_000);
  });

  it('recovers interrupted running runs as failed (preserving existing stage logs) and re-enqueues queued runs on startup without duplicates', async () => {
    const { env, db } = await setupTestEnv();

    const pdfBytes = await createSyntheticPdf(1);
    const pdfA = pdfBytes;
    const pdfB = Buffer.concat([pdfBytes, Buffer.from('% b')]);
    const pdfC = Buffer.concat([pdfBytes, Buffer.from('% c')]);

    // Interrupted 'running' run A: intake succeeded, normalisation was mid-flight
    await createRun(db, {
      id: 'run-interrupted',
      status: 'running',
      origin: 'upload',
      file_name: 'run-a.pdf',
      content: pdfA,
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:00:00.000Z',
    });
    await upsertStageRunning(db, 'run-interrupted', 'intake', { step: 1 }, '2026-11-28T09:00:01.000Z');
    await completeStageLog(db, {
      runId: 'run-interrupted',
      stage: 'intake',
      status: 'success',
      output: { page_count: 1 },
      error: null,
      endedAt: '2026-11-28T09:00:02.000Z',
      durationMs: 1000,
    });
    await upsertStageRunning(
      db,
      'run-interrupted',
      'normalisation',
      { step: 3 },
      '2026-11-28T09:00:03.000Z',
    );

    // Two queued runs B & C persisted out-of-order relative to insertion
    await createRun(db, {
      id: 'run-queued-newer',
      status: 'queued',
      origin: 'upload',
      file_name: 'run-c.pdf',
      content: pdfC,
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:05:00.000Z',
    });
    await createRun(db, {
      id: 'run-queued-older',
      status: 'queued',
      origin: 'upload',
      file_name: 'run-b.pdf',
      content: pdfB,
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:04:00.000Z',
    });

    // Completed run remains untouched
    await createRun(db, {
      id: 'run-already-done',
      status: 'queued',
      origin: 'upload',
      file_name: 'done.pdf',
      content: pdfA,
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T08:00:00.000Z',
    });
    await updateRun(db, 'run-already-done', {
      status: 'completed',
      decision: 'Approve',
      risk_score: 0,
      completed_at: '2026-11-28T08:01:00.000Z',
    });

    const executedOrder: string[] = [];
    const queue = new PipelineQueue(async (runId) => {
      executedOrder.push(runId);
      await executePipelineRun(db, runId, {
        env,
        asOf: FIXED_AS_OF,
        geminiClient: {
          generateContent: (req) =>
            Promise.resolve(
              req.responseMimeType === 'application/json'
                ? JSON.stringify(makeAllMissingExtracted())
                : 'Recovered explanation',
            ),
        },
      });
    });

    const summary = await recoverInterruptedRuns(db, queue);
    expect(summary.failedRunningRunIds).toEqual(['run-interrupted']);
    expect(summary.reenqueuedRunIds).toEqual(['run-queued-older', 'run-queued-newer']);

    // Calling recovery again before queue finishes must not duplicate queued entries
    const secondPass = await recoverInterruptedRuns(db, queue);
    expect(secondPass.failedRunningRunIds).toEqual([]);
    expect(secondPass.reenqueuedRunIds).toEqual([]);

    const interrupted = await getRunById(db, 'run-interrupted');
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.error_message).toBe(INTERRUPTED_RUN_ERROR);

    const interruptedLogs = await listStageLogsByRunId(db, 'run-interrupted');
    expect(interruptedLogs.find((l) => l.stage === 'intake')?.status).toBe('success');
    expect(interruptedLogs.find((l) => l.stage === 'intake')?.output).toEqual({ page_count: 1 });
    expect(interruptedLogs.find((l) => l.stage === 'normalisation')?.status).toBe('failed');
    expect(interruptedLogs.find((l) => l.stage === 'extraction')?.status).toBe('skipped');
    expect(interruptedLogs.find((l) => l.stage === 'explanation')?.status).toBe('skipped');

    await queue.waitForIdle();
    expect(executedOrder).toEqual(['run-queued-older', 'run-queued-newer']);
    expect((await getRunById(db, 'run-queued-older'))?.status).toBe('completed');
    expect((await getRunById(db, 'run-queued-newer'))?.status).toBe('completed');
    expect((await getRunById(db, 'run-already-done'))?.decision).toBe('Approve');
  });

  it('clears partial decision fields on recovered failed runs while preserving completed stage logs, PO budget, and stats counts', async () => {
    const { db } = await setupTestEnv();
    const run = await createRun(db, {
      id: 'run-interrupted-midway',
      status: 'running',
      origin: 'upload',
      file_name: 'interrupted.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T10:00:00.000Z',
    });

    const sampleInvoice: ExtractedInvoice = {
      vendor_name: { value: 'Northstar Industrial Supply Inc', found: true, confidence: 0.99 },
      vendor_address: { value: '420 Industrial Pkwy, Chicago, IL', found: true, confidence: 0.95 },
      vendor_tax_id: { value: '94-3827104', found: true, confidence: 0.99 },
      invoice_number: { value: 'NS-2026-990', found: true, confidence: 0.99 },
      invoice_date: { value: '2026-11-10', found: true, confidence: 0.99 },
      due_date: { value: '2026-12-10', found: true, confidence: 0.99 },
      currency: { value: 'USD', found: true, confidence: 0.99 },
      subtotal: { value: 2000, found: true, confidence: 0.99 },
      tax_amount: { value: 160, found: true, confidence: 0.99 },
      tax_rate: { value: 8, found: true, confidence: 0.99 },
      total: { value: 2160, found: true, confidence: 0.99 },
      po_references: ['PO-2026-1001'],
      line_items: [
        {
          description: 'Heavy-Duty Torque Wrench Set',
          quantity: 10,
          unit_price: 120,
          amount: 1200,
        },
        {
          description: 'Stainless Fastener Assortment Kit',
          quantity: 20,
          unit_price: 40,
          amount: 800,
        },
      ],
      consistency_evidence: [],
    };

    await upsertStageRunning(db, run.id, 'extraction', { file: 'interrupted.pdf' }, '2026-11-28T10:00:01.000Z');
    await completeStageLog(db, {
      runId: run.id,
      stage: 'extraction',
      status: 'success',
      output: { invoice: sampleInvoice },
      error: null,
      endedAt: '2026-11-28T10:00:02.000Z',
      durationMs: 1000,
    });
    await upsertStageRunning(db, run.id, 'explanation', { decision: 'Approve' }, '2026-11-28T10:00:03.000Z');

    // Simulate partial decision/billed_lines written before Stage 7/8 interruption
    await updateRun(db, run.id, {
      po_id: 'PO-2026-1001',
      invoice_total_cents: 216_000,
      decision: 'Approve',
      risk_score: 0,
      decision_reasons: [{ signal_id: 'ok', tier: 4, severity: 'low', summary: 'Partial approve' }],
      billed_lines: [{ po_line_number: 1, quantity: 10, amount_cents: 120_000 }],
    });

    const queue = new PipelineQueue(() => Promise.resolve());
    const recovery = await recoverInterruptedRuns(db, queue, () => '2026-11-28T10:01:00.000Z');
    expect(recovery.failedRunningRunIds).toEqual([run.id]);

    const updated = await getRunById(db, run.id);
    expect(updated?.status).toBe('failed');
    expect(updated?.error_message).toBe(INTERRUPTED_RUN_ERROR);
    expect(updated?.decision).toBeNull();
    expect(updated?.risk_score).toBeNull();
    expect(updated?.decision_reasons).toBeNull();
    expect(updated?.billed_lines).toBeNull();

    // Extracted stage log remains preserved
    const logs = await listStageLogsByRunId(db, run.id);
    expect(logs.find((l) => l.stage === 'extraction')?.status).toBe('success');
    expect(logs.find((l) => l.stage === 'explanation')?.status).toBe('failed');

    // Failed run does not consume PO budget
    const ledger = await getPurchaseOrderBillingLedger(db, 'PO-2026-1001');
    expect(ledger.billed_total_cents).toBe(0);
    expect(ledger.billed_quantity_by_line).toEqual({});

    // Completed stats only count completed runs
    const stats = await getRunStats(db);
    expect(stats.failed_runs).toBe(1);
    expect(stats.completed_runs).toBe(0);
    expect(stats.by_decision.Approve).toBe(0);

    // Even if a broken row manually had status='failed' with a stale decision, stats exclude it
    await updateRun(db,run.id,{decision:'Reject'});
    expect((await getRunStats(db)).by_decision.Reject).toBe(0);
  });
});
