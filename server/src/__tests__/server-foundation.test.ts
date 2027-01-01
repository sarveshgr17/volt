import { testDatabaseUrl } from './postgres.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiErrorSchema,
  ExtractedInvoiceSchema,
  HealthResponseSchema,
  SmokeSseEventSchema,
} from '@volt/shared';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { openDatabase, safeInteger, type DbPool } from '../db/connection.js';
import { checkDatabaseReadHealth, verifyDatabaseStartup } from '../db/health.js';
import { runMigrations } from '../db/migrations.js';
import { PipelineEventBus } from '../pipeline/event-bus.js';
import { PipelineQueue } from '../pipeline/queue.js';
import { SSE_HEARTBEAT_INTERVAL_MS } from '../routes/smoke-sse.js';

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

function listenOnLocalhost(app: ReturnType<typeof createApp>): Promise<RunningServer> {
  return new Promise((resolvePromise) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolvePromise({
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.closeAllConnections();
            server.close((err) => {
              if (err) closeReject(err);
              else closeResolve();
            });
          }),
      });
    });
  });
}

describe('Server foundation, health check, and smoke SSE', () => {
  const tempDirs: string[] = [];
  const dbs: DbPool[] = [];
  const servers: RunningServer[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const db of dbs.splice(0)) {
      await db.end();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates shared schemas and env defaults cleanly', () => {
    const env = loadEnv({DATABASE_URL:'postgresql://localhost/volt_test'});
    expect(env.port).toBe(3001);
    expect(env.geminiModel).toBe('gemini-3.5-flash-lite');
    expect(env.geminiFallbackModel).toBe('gemini-3.1-flash-lite');
    expect(env.databaseUrl).toBe('postgresql://localhost/volt_test');
    expect(() => loadEnv({})).toThrow();

    const parsed = ExtractedInvoiceSchema.parse({
      vendor_name: { value: 'Acme Corp', found: true, confidence: 0.99 },
      vendor_address: { value: null, found: false, confidence: 0 },
      vendor_tax_id: { value: '12-3456789', found: true, confidence: 0.95 },
      invoice_number: { value: 'INV-100', found: true, confidence: 0.98 },
      invoice_date: { value: '2026-11-10', found: true, confidence: 0.97 },
      due_date: { value: null, found: false, confidence: 0 },
      currency: { value: 'USD', found: true, confidence: 0.99 },
      subtotal: { value: 100, found: true, confidence: 0.99 },
      tax_amount: { value: 0, found: true, confidence: 0.99 },
      tax_rate: { value: 0, found: true, confidence: 0.99 },
      total: { value: 100, found: true, confidence: 0.99 },
      po_references: ['PO-2026-1001'],
      line_items: [
        { description: 'Widget', quantity: 10, unit_price: 10, amount: 100 },
      ],
    });
    expect(parsed.consistency_evidence).toEqual([]);
  });

  it('M1 refuses unsafe PostgreSQL integers on read and write', async () => {
    expect(safeInteger('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => safeInteger('9007199254740992')).toThrow(RangeError);
    expect(() => safeInteger(-9007199254740992)).toThrow(RangeError);
    const db = openDatabase(await testDatabaseUrl());
    dbs.push(db);
    await expect(db.query('SELECT 9007199254740992::bigint')).rejects.toThrow(RangeError);
    const result = await db.query<{ cents: number }>('SELECT 9007199254740991::bigint AS cents');
    expect(result.rows[0].cents).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('opens PostgreSQL, verifies startup, and serves read-only health + static SPA', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'volt-phase0-'));
    tempDirs.push(tempDir);

    const dbUrl = await testDatabaseUrl();
    const distDir = path.join(tempDir, 'client-dist');
    mkdirSync(distDir, { recursive: true });
    writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>VOLT</body></html>', 'utf8');

    const env = loadEnv({
      DATABASE_URL: dbUrl,
      NODE_ENV: 'test',
    });

    const db = openDatabase(env.databaseUrl);
    dbs.push(db);

    const startup = await verifyDatabaseStartup(db);
    expect(Date.parse(startup.checkedAt)).toBeGreaterThan(0);

    await runMigrations(db);

    const readHealth = await checkDatabaseReadHealth(db);
    expect(readHealth).toEqual({ ok: true });

    const app = createApp(
      {
        db,
        env,
        pipelineQueue: new PipelineQueue(() => Promise.resolve()),
        eventBus: new PipelineEventBus(),
      },
      { clientDistDir: distDir },
    );
    const srv = await listenOnLocalhost(app);
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('access-control-allow-origin')).toBeNull();

    const body = HealthResponseSchema.parse(await res.json());
    expect(body.ok).toBe(true);
    expect(body.db).toBe('ok');
    expect(body).not.toHaveProperty('wal');
    expect(body.models).toEqual({
      primary: 'gemini-3.5-flash-lite',
      fallback: 'gemini-3.1-flash-lite',
    });

    const spaRes = await fetch(`${srv.baseUrl}/runs/demo`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('VOLT');

    const missing = await fetch(`${srv.baseUrl}/api/does-not-exist`);
    expect(missing.status).toBe(404);
    const errPayload = ApiErrorSchema.parse(await missing.json());
    expect(errPayload.error.code).toBe('NOT_FOUND');
    await dbs.pop()?.end();
    const unavailable = await fetch(srv.baseUrl + '/api/health');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ok:false,db:'error'});
  });

  it('streams SSE smoke events with required headers, Last-Event-ID replay, and ping heartbeat', async () => {
    expect(SSE_HEARTBEAT_INTERVAL_MS).toBe(15_000);

    const tempDir = mkdtempSync(path.join(tmpdir(), 'volt-sse-'));
    tempDirs.push(tempDir);

    const env = loadEnv({
      DATABASE_URL: await testDatabaseUrl(),
      NODE_ENV: 'test',
    });
    const db = openDatabase(env.databaseUrl);
    dbs.push(db);
    await verifyDatabaseStartup(db);
    await runMigrations(db);

    const app = createApp(
      {
        db,
        env,
        pipelineQueue: new PipelineQueue(() => Promise.resolve()),
        eventBus: new PipelineEventBus(),
      },
      {
        clientDistDir: path.join(tempDir, 'no-client-dist'),
        smokeSseOptions: { heartbeatIntervalMs: 30 },
      },
    );
    const srv = await listenOnLocalhost(app);
    servers.push(srv);

    const fullRes = await fetch(`${srv.baseUrl}/api/smoke/sse?intervalMs=0`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('content-type')).toContain('text/event-stream');
    expect(fullRes.headers.get('cache-control')).toBe('no-cache');
    expect(fullRes.headers.get('x-accel-buffering')).toBe('no');

    const fullText = await fullRes.text();
    const dataLines = fullText
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => SmokeSseEventSchema.parse(JSON.parse(line.slice(6))));

    expect(dataLines.map((e) => e.id)).toEqual(['1', '2', '3', '4']);
    expect(dataLines[0]?.type).toBe('smoke_started');
    expect(dataLines[3]?.type).toBe('smoke_completed');

    const replayRes = await fetch(`${srv.baseUrl}/api/smoke/sse?intervalMs=0`, {
      headers: { 'Last-Event-ID': '2' },
    });
    const replayText = await replayRes.text();
    const replayIds = replayText
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => SmokeSseEventSchema.parse(JSON.parse(line.slice(6))).id);
    expect(replayIds).toEqual(['3', '4']);

    const heartbeatChunks: string[] = [];
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const req = http.get(
        `${srv.baseUrl}/api/smoke/sse?intervalMs=50`,
        { agent: false },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            heartbeatChunks.push(chunk);
          });
          res.on('end', () => resolvePromise());
        },
      );
      req.on('error', rejectPromise);
    });
    expect(heartbeatChunks.join('')).toContain(': ping\n\n');
  });
});
