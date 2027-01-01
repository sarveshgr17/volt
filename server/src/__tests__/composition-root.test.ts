import { testDatabaseUrl } from './postgres.js';
import type { AddressInfo } from 'node:net';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthResponseSchema, type ExtractedInvoice } from '@volt/shared';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { openDatabase, type DbPool } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { getPurchaseOrderBillingLedger } from '../db/purchase-orders.repo.js';
import { createRun, getRunById, getRunStats, updateRun } from '../db/runs.repo.js';
import { DEFAULT_SETTINGS } from '../db/seed-data.js';
import { seedReferenceData } from '../db/seed.js';
import { completeStageLog, listStageLogsByRunId, upsertStageRunning } from '../db/stage-logs.repo.js';
import { startServer, type StartedServer } from '../index.js';
import { PipelineEventBus } from '../pipeline/event-bus.js';
import { PipelineQueue } from '../pipeline/queue.js';
import { INTERRUPTED_RUN_ERROR } from '../pipeline/recovery.js';
import type { GeminiTextClient } from '../services/gemini-client.js';

function makeValidExtracted(invoiceNumber: string, quantity: number): ExtractedInvoice {
  const subtotal = quantity * 120;
  const taxAmount = Number((subtotal * 0.08).toFixed(2));
  const total = Number((subtotal + taxAmount).toFixed(2));
  return {
    vendor_name: { value: 'Northstar Industrial Supply Inc', found: true, confidence: 0.99 },
    vendor_address: { value: '420 Industrial Pkwy, Chicago, IL', found: true, confidence: 0.95 },
    vendor_tax_id: { value: '94-3827104', found: true, confidence: 0.99 },
    invoice_number: { value: invoiceNumber, found: true, confidence: 0.99 },
    invoice_date: { value: '2026-11-10', found: true, confidence: 0.99 },
    due_date: { value: '2026-12-10', found: true, confidence: 0.99 },
    currency: { value: 'USD', found: true, confidence: 0.99 },
    subtotal: { value: subtotal, found: true, confidence: 0.99 },
    tax_amount: { value: taxAmount, found: true, confidence: 0.99 },
    tax_rate: { value: 8, found: true, confidence: 0.99 },
    total: { value: total, found: true, confidence: 0.99 },
    po_references: ['PO-2026-1001'],
    line_items: [
      {
        description: 'Heavy-Duty Torque Wrench Set',
        quantity,
        unit_price: 120,
        amount: subtotal,
      },
    ],
    consistency_evidence: [],
  };
}

async function createMinimalPdf(label: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const base = Buffer.from(await doc.save());
  return Buffer.concat([base, Buffer.from(`\n% ${label}\n`)]);
}

describe('D3: server composition root and HTTP app separation', () => {
  const dbs: DbPool[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
    for (const db of dbs.splice(0)) {
      await db.end();
    }
  });

  it('keeps createApp limited to HTTP construction without running recovery or creating a duplicate queue, and serves /api/health on a cleanly migrated DB', async () => {

    const dbUrl = await testDatabaseUrl();

    const env = loadEnv({
      DATABASE_URL: dbUrl,
      DEMO_MODE: 'true',
      NODE_ENV: 'test',
    });

    const db = openDatabase(env.databaseUrl);
    dbs.push(db);
    await runMigrations(db);
    await seedReferenceData(db);

    await createRun(db, {
      id: 'untouched-running',
      status: 'running',
      origin: 'upload',
      file_name: 'a.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
    });
    await createRun(db, {
      id: 'untouched-queued',
      status: 'queued',
      origin: 'upload',
      file_name: 'b.pdf',
      content: Buffer.from('%PDF-1.4'),
      settings_snapshot: DEFAULT_SETTINGS,
    });

    const pipelineQueue = new PipelineQueue(() => Promise.resolve());
    const eventBus = new PipelineEventBus();
    const app = createApp({ db, env, pipelineQueue, eventBus });

    // Observable proof: createApp neither mutated persisted runs nor enqueued anything
    expect((await getRunById(db, 'untouched-running'))?.status).toBe('running');
    expect((await getRunById(db, 'untouched-queued'))?.status).toBe('queued');
    expect(pipelineQueue.getSnapshot()).toEqual({ activeRunId: null, queuedRunIds: [] });

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    closers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
    );

    const address = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${String(address.port)}/api/health`);
    expect(res.status).toBe(200);
    const body = HealthResponseSchema.parse(await res.json());
    expect(body.ok).toBe(true);
    expect(body.db).toBe('ok');
    expect(body).not.toHaveProperty('wal');
  });

  it('boots cleanly from index.ts on an empty migrated database, serves /api/health, and does not attach process signal handlers on import', async () => {

    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');

    const started: StartedServer = await startServer({
      rawEnv: {
        DATABASE_URL: await testDatabaseUrl(),
        DEMO_MODE: 'true',
        NODE_ENV: 'test',
      },
      host: '127.0.0.1',
      port: 0,
    });
    closers.push(() => started.close());

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(started.appliedMigrationsCount).toBeGreaterThan(0);
    expect(started.recovery).toEqual({
      failedRunningRunIds: [],
      reenqueuedRunIds: [],
    });

    const healthRes = await fetch(`${started.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = HealthResponseSchema.parse(await healthRes.json());
    expect(health.ok).toBe(true);
    expect(health.db).toBe('ok');
    expect(health).not.toHaveProperty('wal');
  });

  it('executes recovery exactly once through the single shared queue on index.ts boot without duplicate execution or duplicate billing', async () => {

    const dbUrl = await testDatabaseUrl();
    // Pre-populate database with one interrupted running run and two queued runs (inserted out of chronological order)
    const preDb = openDatabase(dbUrl);
    await runMigrations(preDb);
    await seedReferenceData(preDb);

    await createRun(preDb, {
      id: 'pre-boot-running',
      status: 'running',
      origin: 'upload',
      file_name: 'running.pdf',
      content: await createMinimalPdf('running-pdf'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:00:00.000Z',
    });
    await upsertStageRunning(preDb, 'pre-boot-running', 'intake', { step: 1 }, '2026-11-28T09:00:01.000Z');
    await completeStageLog(preDb, {
      runId: 'pre-boot-running',
      stage: 'intake',
      status: 'success',
      output: { page_count: 1 },
      error: null,
      endedAt: '2026-11-28T09:00:02.000Z',
      durationMs: 500,
    });
    await upsertStageRunning(preDb, 'pre-boot-running', 'normalisation', { step: 3 }, '2026-11-28T09:00:03.000Z');
    await updateRun(preDb, 'pre-boot-running', {
      po_id: 'PO-2026-1001',
      invoice_total_cents: 216_000,
      decision: 'Approve',
      risk_score: 0,
      decision_reasons: [{ signal_id: 'partial', tier: 4, severity: 'low', summary: 'Partial state' }],
      billed_lines: [{ po_line_number: 1, quantity: 10, amount_cents: 120_000 }],
    });

    await createRun(preDb, {
      id: 'pre-boot-queued-newer',
      status: 'queued',
      origin: 'upload',
      file_name: 'queued-newer.pdf',
      content: await createMinimalPdf('newer-pdf'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:05:00.000Z',
    });
    await createRun(preDb, {
      id: 'pre-boot-queued-older',
      status: 'queued',
      origin: 'upload',
      file_name: 'queued-older.pdf',
      content: await createMinimalPdf('older-pdf'),
      settings_snapshot: DEFAULT_SETTINGS,
      created_at: '2026-11-28T09:04:00.000Z',
    });
    await preDb.end();

    let firstExtractionEntered: () => void = () => undefined;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstExtractionEntered = resolve;
    });
    let releaseFirstExtraction: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstExtraction = resolve;
    });

    const extractionOrder: string[] = [];
    const geminiClient: GeminiTextClient = {
      generateContent: async (req) => {
        if (req.responseMimeType !== 'application/json') {
          return 'Recovered explanation summary.';
        }
        const callNumber = extractionOrder.length + 1;
        const invoiceNo = `NS-BOOT-${String(callNumber)}`;
        const quantity = callNumber === 1 ? 4 : 3;
        extractionOrder.push(invoiceNo);
        if (callNumber === 1) {
          firstExtractionEntered();
          await firstGate;
        }
        return JSON.stringify(makeValidExtracted(invoiceNo, quantity));
      },
    };

    const started = await startServer({
      rawEnv: {
        DATABASE_URL: dbUrl,
        DEMO_MODE: 'true',
        GEMINI_API_KEY: 'boot-test-key',
        NODE_ENV: 'test',
      },
      host: '127.0.0.1',
      port: 0,
      runnerOptions: {
        geminiClient,
        asOf: '2026-11-28',
      },
    });
    closers.push(() => started.close());

    // Boot recovery ran synchronously before listening: running run marked failed and cleared
    expect(started.recovery).toEqual({
      failedRunningRunIds: ['pre-boot-running'],
      reenqueuedRunIds: ['pre-boot-queued-older', 'pre-boot-queued-newer'],
    });
    expect((await started.db.query('SELECT id FROM uploaded_files')).rowCount).toBe(3);

    const recoveredRunning = await getRunById(started.db, 'pre-boot-running');
    expect(recoveredRunning?.status).toBe('failed');
    expect(recoveredRunning?.error_message).toBe(INTERRUPTED_RUN_ERROR);
    expect(recoveredRunning?.decision).toBeNull();
    expect(recoveredRunning?.billed_lines).toBeNull();

    const recoveredLogs = await listStageLogsByRunId(started.db, 'pre-boot-running');
    expect(recoveredLogs).toHaveLength(8);
    expect(recoveredLogs.find((l) => l.stage === 'intake')?.status).toBe('success');
    expect(recoveredLogs.find((l) => l.stage === 'normalisation')?.status).toBe('failed');
    expect(recoveredLogs.find((l) => l.stage === 'explanation')?.status).toBe('skipped');

    // Wait for first recovered queued run to start executing, then confirm /api/demo/reset observes the shared active queue
    await firstEnteredPromise;
    const blockedReset = await fetch(`${started.baseUrl}/api/demo/reset`, { method: 'POST' });
    expect(blockedReset.status).toBe(409);

    releaseFirstExtraction();
    await started.pipelineQueue.waitForIdle();

    // Observable single-execution checks: each queued run processed once, FIFO order, exact PO ledger total
    expect(extractionOrder).toEqual(['NS-BOOT-1', 'NS-BOOT-2']);
    const olderRun = await getRunById(started.db, 'pre-boot-queued-older');
    const newerRun = await getRunById(started.db, 'pre-boot-queued-newer');
    expect(olderRun?.status).toBe('completed');
    expect(newerRun?.status).toBe('completed');
    expect(olderRun?.decision).toBe('Approve');
    expect(newerRun?.decision).toBe('Approve');
    expect(olderRun?.invoice_number_norm).toBe('NSBOOT1');
    expect(newerRun?.invoice_number_norm).toBe('NSBOOT2');

    const stats = await getRunStats(started.db);
    expect(stats.failed_runs).toBe(1);
    expect(stats.completed_runs).toBe(2);

    const ledger = await getPurchaseOrderBillingLedger(started.db, 'PO-2026-1001');
    expect(ledger.billed_total_cents).toBe(90_720);
    expect(ledger.billed_quantity_by_line).toEqual({ 1: 7 });
  });
});
