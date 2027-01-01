import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Router, type Response } from 'express';
import {
  BatchCreateRunsResponseSchema,
  CreateRunResponseSchema,
  CreateSampleRunRequestSchema,
  ExportRunsQuerySchema,
  ListRunsQuerySchema,
  ListRunsResponseSchema,
  MAX_BATCH_UPLOAD_FILES,
  type SseRunEvent,
} from '@volt/shared';
import { sendPdf } from './pdf.js';
import type { Database } from '../db/connection.js';
import {
  createRun,
  createRunsBatch,
  getRunById,
  getRunDetailById,
  getRunsForExport,
  listRuns,
  prepareRunForRerunTransactionally,
  type RunExportRow,
} from '../db/runs.repo.js';
import { getAllSettings } from '../db/settings.repo.js';
import {
  buildReplayEventsFromDbState,
  parseNumericEventId,
  PipelineEventBus,
} from '../pipeline/event-bus.js';
import type { PipelineQueue } from '../pipeline/queue.js';
import { listStageLogsByRunId } from '../db/stage-logs.repo.js';
import {
  createIpRateLimiter,
  DEFAULT_BATCH_RUN_CREATE_RATE_LIMIT,
  DEFAULT_RUN_CREATE_RATE_LIMIT,
  DEFAULT_RUN_RERUN_RATE_LIMIT,
  type RateLimitRuleOptions,
} from '../middleware/rate-limit.js';
import {
  createInMemoryPdfUploadMiddleware,
  DEFAULT_TEST_INVOICES_DIR,
  resolveSampleEntry,
  validatePdfBuffer,
} from '../services/intake-files.js';
import { sendApiError } from './api-error.js';
import { SSE_HEARTBEAT_INTERVAL_MS } from './smoke-sse.js';

export interface RunsRouterOptions {
  db: Database;
  queue: PipelineQueue;
  eventBus: PipelineEventBus;
  testInvoicesDir?: string;
  heartbeatIntervalMs?: number;
  createRunRateLimit?: RateLimitRuleOptions;
  createBatchRunRateLimit?: RateLimitRuleOptions;
  rerunRunRateLimit?: RateLimitRuleOptions;
}

function writeSseEvent(res: Response, event: SseRunEvent): void {
  res.write(`id: ${event.event_id}\n`);
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

const EXPORT_CSV_HEADERS = [
  'run_id',
  'status',
  'decision',
  'vendor_id',
  'vendor_name',
  'invoice_number',
  'invoice_date',
  'po_number',
  'currency',
  'subtotal',
  'tax',
  'total',
  'risk_score',
  'reviewer_decision',
  'completed_at',
] as const;

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const SIGNED_NUMERIC_RE = /^-?\d+(\.\d+)?$/;

function formatCentsAsDollars(cents: number | null): string {
  if (cents === null) {
    return '';
  }
  return (cents / 100).toFixed(2);
}

function escapeCsvCell(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') {
    return '';
  }
  let safe = value;
  if (FORMULA_PREFIX_RE.test(safe) && !SIGNED_NUMERIC_RE.test(safe)) {
    safe = `'${safe}`;
  }
  if (/[,"\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function serializeRunsExportCsv(rows: ReadonlyArray<RunExportRow>): string {
  const lines: string[] = [EXPORT_CSV_HEADERS.join(',')];

  for (const row of rows) {
    const cells = [
      row.run_id,
      row.status,
      row.decision ?? '',
      row.vendor_id ?? '',
      row.vendor_name ?? '',
      row.invoice_number ?? '',
      row.invoice_date ?? '',
      row.po_number ?? '',
      row.currency ?? '',
      formatCentsAsDollars(row.subtotal_cents),
      formatCentsAsDollars(row.tax_cents),
      formatCentsAsDollars(row.total_cents),
      row.risk_score !== null ? String(row.risk_score) : '',
      row.reviewer_decision ?? '',
      row.completed_at ?? '',
    ];
    lines.push(cells.map((cell) => escapeCsvCell(cell)).join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}

function normalizeDateToFilter(dateTo: string | undefined): string | undefined {
  if (!dateTo) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    return `${dateTo}T23:59:59.999Z`;
  }
  return dateTo;
}

export function createRunsRouter(options: RunsRouterOptions): Router {
  const { db, queue, eventBus } = options;
  const testInvoicesDir = options.testInvoicesDir ?? DEFAULT_TEST_INVOICES_DIR;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
  const router = Router();

  const getMaxUploadSizeMb = async () => (await getAllSettings(db)).max_upload_size_mb;
  const uploadMiddleware = createInMemoryPdfUploadMiddleware({ getMaxUploadSizeMb });
  const batchUploadMiddleware = createInMemoryPdfUploadMiddleware({
    getMaxUploadSizeMb,
    batch: true,
  });

  const createRunRateLimiter = createIpRateLimiter({
    maxRequests:
      options.createRunRateLimit?.maxRequests ?? DEFAULT_RUN_CREATE_RATE_LIMIT.maxRequests,
    windowMs: options.createRunRateLimit?.windowMs ?? DEFAULT_RUN_CREATE_RATE_LIMIT.windowMs,
    nowMs: options.createRunRateLimit?.nowMs,
    message:
      options.createRunRateLimit?.message ??
      'Too many invoice run submissions from this IP address; please wait before submitting more',
  });

  const createBatchRunRateLimiter = createIpRateLimiter({
    maxRequests:
      options.createBatchRunRateLimit?.maxRequests ??
      DEFAULT_BATCH_RUN_CREATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.createBatchRunRateLimit?.windowMs ?? DEFAULT_BATCH_RUN_CREATE_RATE_LIMIT.windowMs,
    nowMs: options.createBatchRunRateLimit?.nowMs,
    message:
      options.createBatchRunRateLimit?.message ??
      'Too many batch upload submissions from this IP address; please wait before submitting more',
  });

  const rerunRunRateLimiter = createIpRateLimiter({
    maxRequests: options.rerunRunRateLimit?.maxRequests ?? DEFAULT_RUN_RERUN_RATE_LIMIT.maxRequests,
    windowMs: options.rerunRunRateLimit?.windowMs ?? DEFAULT_RUN_RERUN_RATE_LIMIT.windowMs,
    nowMs: options.rerunRunRateLimit?.nowMs,
    message:
      options.rerunRunRateLimit?.message ??
      'Too many invoice rerun requests from this IP address; please wait before retrying',
  });

  router.post('/runs', createRunRateLimiter, uploadMiddleware, async (req, res) => {
    const settings = await getAllSettings(db);
    let content: Buffer;
    let name: string;
    if (req.file) {
      content = req.file.buffer;
      name = req.file.originalname;
    } else {
      const body = CreateSampleRunRequestSchema.safeParse(req.body);
      if (!body.success) {
        sendApiError(res, 400, 'INVALID_REQUEST', 'Provide a PDF upload or a sample ID');
        return;
      }
      const sample = resolveSampleEntry(body.data.sample, testInvoicesDir);
      if (!sample) {
        sendApiError(res, 404, 'SAMPLE_NOT_FOUND', 'Bundled sample does not exist');
        return;
      }
      content = await readFile(sample.absolutePath);
      name = sample.entry.file_name;
    }
    await validatePdfBuffer(content, {
      maxUploadSizeMb: settings.max_upload_size_mb,
      maxPages: settings.max_pages,
    });
    const run = await createRun(db, {
      id: randomUUID(),
      origin: req.file ? 'upload' : 'sample',
      file_name: name,
      content,
      settings_snapshot: settings,
    });
    queue.enqueue(run.id);
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json(CreateRunResponseSchema.parse({ run }));
  });

  router.post('/runs/batch', createBatchRunRateLimiter, batchUploadMiddleware, async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length || files.length > MAX_BATCH_UPLOAD_FILES) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Upload 1 to 15 PDF files under "files"');
      return;
    }
    const settings = await getAllSettings(db);
    for (const file of files) {
      await validatePdfBuffer(file.buffer, {
        maxUploadSizeMb: settings.max_upload_size_mb,
        maxPages: settings.max_pages,
      });
    }
    const runs = await createRunsBatch(
      db,
      files.map((file) => ({
        id: randomUUID(),
        origin: 'upload',
        file_name: file.originalname,
        content: file.buffer,
        settings_snapshot: settings,
      })),
    );
    for (const run of runs) queue.enqueue(run.id);
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json(BatchCreateRunsResponseSchema.parse({ runs }));
  });

  router.get('/runs', async (req, res) => {
    const parsedQuery = ListRunsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      sendApiError(
        res,
        400,
        'INVALID_REQUEST',
        'Invalid query parameters for runs listing',
        parsedQuery.error.issues,
      );
      return;
    }

    const q = parsedQuery.data;
    const result = await listRuns(db, {
      decision: q.decision,
      status: q.status,
      vendor: q.vendor,
      vendorId: q.vendorId,
      poId: q.poId,
      dateFrom: q.dateFrom,
      dateTo: normalizeDateToFilter(q.dateTo),
      search: q.search ?? q.q,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
      page: q.page,
      pageSize: q.pageSize,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(ListRunsResponseSchema.parse(result));
  });

  router.get('/runs/export', async (req, res) => {
    const parsedQuery = ExportRunsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      sendApiError(
        res,
        400,
        'INVALID_REQUEST',
        'Invalid query parameters for runs export',
        parsedQuery.error.issues,
      );
      return;
    }

    const q = parsedQuery.data;
    const rows = await getRunsForExport(db, {
      decision: q.decision,
      status: q.status,
      vendor: q.vendor,
      vendorId: q.vendorId,
      poId: q.poId,
      dateFrom: q.dateFrom,
      dateTo: normalizeDateToFilter(q.dateTo),
      search: q.search ?? q.q,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });

    const csvBody = serializeRunsExportCsv(rows);
    const exportDate = new Date().toISOString().slice(0, 10);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="volt-runs-export-${exportDate}.csv"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(csvBody);
  });

  router.get('/runs/:id', async (req, res) => {
    const runId = req.params.id ?? '';
    const detail = await getRunDetailById(db, runId);
    if (!detail) {
      sendApiError(res, 404, 'RUN_NOT_FOUND', `Run "${runId}" was not found`);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(detail);
  });

  router.post('/runs/:id/rerun', rerunRunRateLimiter, async (req, res) => {
    const runId = typeof req.params.id === 'string' ? req.params.id : '';
    if (queue.hasRun(runId)) {
      sendApiError(res, 409, 'RUN_IN_PROGRESS', `Run "${runId}" is already queued or running`);
      return;
    }

    const prepared = await prepareRunForRerunTransactionally(db, runId);
    if (!prepared.ok) {
      if (prepared.reason === 'not_found') {
        sendApiError(res, 404, 'RUN_NOT_FOUND', `Run "${runId}" was not found`);
        return;
      }
      sendApiError(res, 409, 'RUN_IN_PROGRESS', `Run "${runId}" is already queued or running`);
      return;
    }

    queue.enqueue(prepared.run.id);
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json(CreateRunResponseSchema.parse({ run: prepared.run }));
  });

  router.get('/runs/:id/events', async (req, res) => {
    const runId = req.params.id ?? '';
    const initialRun = await getRunById(db, runId);
    if (res.destroyed) return;
    if (!initialRun) {
      sendApiError(res, 404, 'RUN_NOT_FOUND', `Run "${runId}" was not found`);
      return;
    }

    const lastEventId = parseNumericEventId(req.header('last-event-id'));
    let lastSentSeq = lastEventId;
    let closed = false;
    let replayFinished = false;
    const bufferedLiveEvents: SseRunEvent[] = [];
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let unsubscribe: (() => void) | null = null;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    const emitIfNew = (event: SseRunEvent): boolean => {
      if (closed || res.writableEnded) return false;
      const seq = parseNumericEventId(event.event_id);
      if (seq <= lastSentSeq) return false;
      lastSentSeq = seq;
      writeSseEvent(res, event);
      if (event.type === 'run_completed' || event.type === 'run_failed') {
        cleanup();
        res.end();
        return true;
      }
      return false;
    };

    // Subscribe before the DB snapshot so no live event is missed during handoff.
    unsubscribe = eventBus.subscribe(runId, (liveEvent) => {
      if (closed) return;
      if (!replayFinished) {
        bufferedLiveEvents.push(liveEvent);
        return;
      }
      emitIfNew(liveEvent);
    });

    req.on('close', cleanup);
    res.on('close', cleanup);

    // Keep headers unsent until replay reads succeed, so Express can still return JSON on errors.
    let snapshotRun;
    let replayEvents;
    try {
      snapshotRun = (await getRunById(db, runId)) ?? initialRun;
      const logs = await listStageLogsByRunId(db, runId);
      replayEvents = buildReplayEventsFromDbState(snapshotRun, logs);
    } catch (error) {
      cleanup();
      throw error;
    }
    if (closed) return;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    for (const ev of replayEvents) {
      if (emitIfNew(ev)) {
        return;
      }
    }

    if (snapshotRun.status === 'completed' || snapshotRun.status === 'failed') {
      cleanup();
      res.end();
      return;
    }

    replayFinished = true;
    for (const buffered of bufferedLiveEvents) {
      if (emitIfNew(buffered)) {
        return;
      }
    }
    bufferedLiveEvents.length = 0;

    heartbeatTimer = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, heartbeatIntervalMs);
  });

  router.get('/runs/:id/file', async (req, res) => {
    const runId = req.params.id ?? '';
    const run = await getRunById(db, runId);
    if (!run) {
      sendApiError(res, 404, 'RUN_NOT_FOUND', `Run "${runId}" was not found`);
      return;
    }

    await sendPdf(db, res, run.uploaded_file_id);
  });

  return router;
}
