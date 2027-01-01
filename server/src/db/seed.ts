import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SeedRunEntrySchema, type SeedRunEntry } from '@volt/shared';
import { REPO_ROOT } from '../config/env.js';
import { OWNER_ID, transaction, type Database } from './connection.js';
import { insertPurchaseOrderIfAbsent } from './purchase-orders.repo.js';
import { createRun, updateRun, countRuns } from './runs.repo.js';
import { DEFAULT_SETTINGS, SEED_PURCHASE_ORDERS, SEED_VENDORS } from './seed-data.js';
import { writeSettings } from './settings.repo.js';
import { insertVendorIfAbsent } from './vendors.repo.js';

export interface ReferenceSeedSummary {
  vendorsInserted: number;
  purchaseOrdersInserted: number;
  settingsInserted: number;
}

export interface HistorySeedOptions {
  seedRunsPath?: string;
  resolveFilePath?: (storedPath: string) => string;
}

export interface HistorySeedResult {
  inserted: number;
  skippedReason: 'runs_not_empty' | 'seed_file_missing' | 'missing_pdf_files' | null;
}

function defaultResolveSeedFile(storedPath: string): string {
  return path.isAbsolute(storedPath) ? storedPath : path.resolve(REPO_ROOT, storedPath);
}

async function loadValidatedHistoryEntries(
  options: HistorySeedOptions,
): Promise<{ entries: SeedRunEntry[]; skippedReason: HistorySeedResult['skippedReason'] }> {
  const seedRunsPath = options.seedRunsPath;
  if (!seedRunsPath || !existsSync(seedRunsPath)) {
    return { entries: [], skippedReason: 'seed_file_missing' };
  }

  const rawText = await readFile(seedRunsPath, 'utf8');
  const entries = SeedRunEntrySchema.array().parse(JSON.parse(rawText));
  const resolveFilePath = options.resolveFilePath ?? defaultResolveSeedFile;

  for (const entry of entries) {
    const resolved = resolveFilePath(entry.file_path);
    if (!existsSync(resolved)) {
      return { entries: [], skippedReason: 'missing_pdf_files' };
    }
  }

  return { entries, skippedReason: null };
}

async function insertHistoryEntries(
  db: Database,
  entries: readonly SeedRunEntry[],
  options: HistorySeedOptions,
) {
  const resolvePath = options.resolveFilePath ?? defaultResolveSeedFile;
  for (const entry of entries) {
    await createRun(db, { ...entry, content: await readFile(resolvePath(entry.file_path)) });
    await updateRun(db, entry.id, entry);
    for (const log of entry.stage_logs) {
      await db.query(
        `INSERT INTO stage_logs(owner_id,run_id,stage,status,input,output,error,started_at,ended_at,duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          OWNER_ID,
          entry.id,
          log.stage,
          log.status,
          log.input,
          log.output,
          log.error,
          log.started_at,
          log.ended_at,
          log.duration_ms,
        ],
      );
    }
  }
  return entries.length;
}

export async function seedReferenceData(db: Database): Promise<ReferenceSeedSummary> {
  return transaction(db, async (client) => {
    let vendorsInserted = 0;
    let purchaseOrdersInserted = 0;
    for (const vendor of SEED_VENDORS) {
      if (await insertVendorIfAbsent(client, vendor)) vendorsInserted++;
    }
    for (const po of SEED_PURCHASE_ORDERS) {
      if (await insertPurchaseOrderIfAbsent(client, po)) purchaseOrdersInserted++;
    }
    const settingsInserted = await writeSettings(
      client,
      DEFAULT_SETTINGS,
      new Date().toISOString(),
      true,
    );
    return { vendorsInserted, purchaseOrdersInserted, settingsInserted };
  });
}

export async function seedHistoryRunsIfEmpty(
  db: Database,
  options: HistorySeedOptions = {},
): Promise<HistorySeedResult> {
  return transaction(db, async (client): Promise<HistorySeedResult> => {
    if (await countRuns(client)) return { inserted: 0, skippedReason: 'runs_not_empty' };
    const { entries, skippedReason } = await loadValidatedHistoryEntries(options);
    const inserted = await insertHistoryEntries(client, entries, options);
    return { inserted, skippedReason };
  });
}

export async function resetDemoData(db: Database, options: HistorySeedOptions = {}) {
  return transaction(db, async (client) => {
    for (const table of ['stage_logs', 'runs', 'purchase_orders', 'vendors', 'settings']) {
      await client.query(`DELETE FROM ${table} WHERE owner_id=$1`, [OWNER_ID]);
    }
    const deleted = await client.query('DELETE FROM uploaded_files WHERE owner_id=$1', [OWNER_ID]);
    await seedReferenceData(client);
    return {
      ...(await seedHistoryRunsIfEmpty(client, options)),
      filesDeleted: deleted.rowCount ?? 0,
    };
  });
}
