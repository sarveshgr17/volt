import {
  SettingKeySchema,
  SettingsMapSchema,
  type SettingKey,
  type SettingsMap,
} from '@volt/shared';
import { OWNER_ID, transaction, type Database } from './connection.js';
import { DEFAULT_SETTINGS } from './seed-data.js';

export async function getAllSettings(db: Database): Promise<SettingsMap> {
  const { rows } = await db.query<{ key: string; value: unknown }>(
    'SELECT key,value FROM settings WHERE owner_id=$1',
    [OWNER_ID],
  );
  const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const row of rows) merged[SettingKeySchema.parse(row.key)] = row.value;
  return SettingsMapSchema.parse(merged);
}

export async function getSetting<K extends SettingKey>(
  db: Database,
  key: K,
): Promise<SettingsMap[K]> {
  return (await getAllSettings(db))[key];
}

export class SettingsValidationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

export async function writeSettings(
  db: Database,
  settings: SettingsMap,
  updatedAt: string,
  seed = false,
) {
  const result = await db.query(
    `INSERT INTO settings(owner_id,key,value,updated_at)
     SELECT $1,key,value,$3 FROM jsonb_each($2::jsonb)
     ON CONFLICT(owner_id,key) DO ` +
      (seed ? 'NOTHING' : 'UPDATE SET value=excluded.value,updated_at=excluded.updated_at'),
    [OWNER_ID, settings, updatedAt],
  );
  return result.rowCount ?? 0;
}

export async function upsertSettings(
  db: Database,
  patch: Partial<SettingsMap>,
  updatedAt = new Date().toISOString(),
) {
  return transaction(db, async (client) => {
    const settings = SettingsMapSchema.parse({ ...(await getAllSettings(client)), ...patch });
    if (settings.vendor_match_lookalike_threshold >= settings.vendor_match_probable_threshold) {
      throw new SettingsValidationError(
        400,
        'INVALID_REQUEST',
        'vendor_match_lookalike_threshold must be strictly less than vendor_match_probable_threshold',
      );
    }
    await writeSettings(client, settings, updatedAt);
    return settings;
  });
}

export const updateSettingsValidated = upsertSettings;

export async function restoreDefaultSettings(db: Database, updatedAt = new Date().toISOString()) {
  await writeSettings(db, DEFAULT_SETTINGS, updatedAt);
  return { ...DEFAULT_SETTINGS };
}
