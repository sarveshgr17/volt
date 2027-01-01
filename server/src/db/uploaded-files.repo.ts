import { createHash, randomUUID } from 'node:crypto';
import { sanitizeDisplayFilename } from '../services/intake-files.js';
import { OWNER_ID, type Database } from './connection.js';

export async function storePdf(db: Database, name: string, content: Buffer) {
  const id = randomUUID();
  const fileName = sanitizeDisplayFilename(name);
  const digest = createHash('sha256').update(content).digest();
  await db.query(
    `INSERT INTO uploaded_files (owner_id,id,file_name,mime_type,size_bytes,sha256,content)
     VALUES ($1,$2,$3,'application/pdf',$4,$5,$6)`,
    [OWNER_ID, id, fileName, content.length, digest, content],
  );
  return { id, fileName, hash: digest.toString('hex') };
}

export async function getPdf(db: Database, id: string) {
  const { rows } = await db.query<{ file_name: string; content: Buffer; sha256: Buffer }>(
    'SELECT file_name,content,sha256 FROM uploaded_files WHERE owner_id=$1 AND id=$2',
    [OWNER_ID, id],
  );
  return rows[0] ?? null;
}
