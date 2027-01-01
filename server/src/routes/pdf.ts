import type { Response } from 'express';
import type { Database } from '../db/connection.js';
import { getPdf } from '../db/uploaded-files.repo.js';
import { sanitizeDisplayFilename } from '../services/intake-files.js';
import { sendApiError } from './api-error.js';

export async function sendPdf(db: Database, res: Response, id?: string | null): Promise<void> {
  const file = id ? await getPdf(db, id) : null;
  if (!file) {
    sendApiError(res, 404, 'FILE_NOT_FOUND', 'Source PDF was not found');
    return;
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', file.content.length);
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${sanitizeDisplayFilename(file.file_name)}"`,
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(file.content);
}
