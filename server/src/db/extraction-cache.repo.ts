import { ExtractionCacheEntrySchema, type ExtractionCacheEntry } from '@volt/shared';
import { OWNER_ID, type Database } from './connection.js';

export async function getCachedExtraction(
  db: Database,
  fileHash: string,
  extractionVersion: string,
): Promise<ExtractionCacheEntry | null> {
  const { rows } = await db.query(
    `SELECT file_hash, extraction_version, model, extracted_json, created_at
     FROM extraction_cache WHERE owner_id=$1 AND file_hash=$2 AND extraction_version=$3`,
    [OWNER_ID, fileHash, extractionVersion],
  );
  return rows[0] ? ExtractionCacheEntrySchema.parse(rows[0]) : null;
}

export async function putCachedExtraction(
  db: Database,
  entry: ExtractionCacheEntry,
): Promise<void> {
  const data = ExtractionCacheEntrySchema.parse(entry);
  await db.query(
    `INSERT INTO extraction_cache (owner_id,file_hash,extraction_version,model,extracted_json,created_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [
      OWNER_ID,
      data.file_hash,
      data.extraction_version,
      data.model,
      data.extracted_json,
      data.created_at,
    ],
  );
}
