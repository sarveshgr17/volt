import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { PDFDocument } from 'pdf-lib';
import {
  MAX_BATCH_UPLOAD_FILES,
  ScenarioManifestEntrySchema,
  type ScenarioManifestEntry,
} from '@volt/shared';
import { REPO_ROOT } from '../config/env.js';

export const DEFAULT_TEST_INVOICES_DIR = path.join(REPO_ROOT, 'server', 'test-invoices');

const HARD_LIMIT_MB = 10;

export class IntakeError extends Error {
  readonly code: string;

  constructor(message: string, code = 'INTAKE_FAILED') {
    super(message);
    this.name = 'IntakeError';
    this.code = code;
  }
}

export class UploadRejectedError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UploadRejectedError';
    this.status = status;
    this.code = code;
  }
}

export interface ValidatedPdfIntake {
  byteSize: number;
  pageCount: number;
  sha256: string;
  buffer: Buffer;
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedRoot = path.resolve(rootDir);
  const rootWithSep = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  return normalizedTarget.startsWith(rootWithSep);
}

/**
 * Strip path traversal components and unsafe header characters for display/Content-Disposition.
 */
export function sanitizeDisplayFilename(rawName: string, fallback = 'invoice.pdf'): string {
  const base = path.basename(rawName.trim());
  const cleaned = base
    .replace(/[\r\n\0"\\/]+/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 180);
}

export async function validatePdfBuffer(
  buffer: Buffer,
  options: {
    maxUploadSizeMb: number;
    maxPages: number;
  },
): Promise<ValidatedPdfIntake> {
  if (buffer.byteLength === 0) {
    throw new IntakeError('PDF file is empty (0 bytes)', 'EMPTY_PDF');
  }

  const maxBytes = Math.min(HARD_LIMIT_MB, options.maxUploadSizeMb) * 1024 * 1024;
  if (buffer.byteLength > maxBytes) {
    throw new IntakeError(
      `PDF exceeds max_upload_size_mb (${String(options.maxUploadSizeMb)} MB)`,
      'FILE_TOO_LARGE',
    );
  }

  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new IntakeError('File does not start with valid %PDF- magic bytes', 'INVALID_PDF_MAGIC');
  }

  let pageCount: number;
  try {
    const pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: false });
    pageCount = pdfDoc.getPageCount();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to parse PDF structure';
    const isEncrypted = /encrypt/i.test(msg);
    throw new IntakeError(
      isEncrypted
        ? 'Encrypted or password-protected PDFs are not supported'
        : 'Corrupt or unreadable PDF structure',
      isEncrypted ? 'ENCRYPTED_PDF' : 'CORRUPT_PDF',
    );
  }

  if (pageCount < 1 || pageCount > options.maxPages) {
    throw new IntakeError(
      `PDF has ${String(pageCount)} page(s), exceeding max_pages (${String(options.maxPages)})`,
      'PAGE_LIMIT_EXCEEDED',
    );
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');

  return {
    byteSize: buffer.byteLength,
    pageCount,
    sha256,
    buffer,
  };
}

function isPdfMimeAndExtension(file: Express.Multer.File): boolean {
  const ext = path.extname(path.basename(file.originalname)).toLowerCase();
  const mime = file.mimetype.split(';')[0]?.trim().toLowerCase() ?? '';
  return ext === '.pdf' && mime === 'application/pdf';
}

export function createInMemoryPdfUploadMiddleware(options: {
  getMaxUploadSizeMb: () => Promise<number>;
  batch?: boolean;
}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const count = options.batch ? MAX_BATCH_UPLOAD_FILES : 1;
    const limit = Math.min(HARD_LIMIT_MB, await options.getMaxUploadSizeMb());
    const maxBytes = limit * 1024 * 1024;
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string') {
      const declaredLength = Number.parseInt(rawContentLength, 10);
      if (Number.isFinite(declaredLength) && declaredLength > count * maxBytes + 1_048_576) {
        next(
          new UploadRejectedError(
            413,
            'FILE_TOO_LARGE',
            `Uploaded file exceeds the ${String(limit)} MB limit`,
          ),
        );
        return;
      }
    }

    const upload = multer({
      storage: multer.memoryStorage(),
      limits: {
        // Multer signals LIMIT_FILE_SIZE when the limit is reached.
        fileSize: maxBytes + 1,
        files: count,
        fields: 5,
        fieldSize: 16 * 1024,
        parts: count + 6,
      },
      fileFilter: (_req, file, cb) => {
        if (!isPdfMimeAndExtension(file)) {
          cb(
            new UploadRejectedError(
              415,
              'INVALID_FILE_TYPE',
              'Only PDF uploads (.pdf with application/pdf MIME type) are accepted',
            ),
          );
          return;
        }
        cb(null, true);
      },
    });
    const receive = options.batch ? upload.array('files', count) : upload.single('file');

    receive(req, res, (err: unknown) => {
      if (err) {
        if (err instanceof MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            next(
              new UploadRejectedError(
                413,
                'FILE_TOO_LARGE',
                `Uploaded file exceeds the ${String(limit)} MB limit`,
              ),
            );
            return;
          }
          next(new UploadRejectedError(400, 'INVALID_UPLOAD', err.message));
          return;
        }
        next(err);
        return;
      }
      next();
    });
  };
}

export function loadSampleManifest(
  testInvoicesDir: string = DEFAULT_TEST_INVOICES_DIR,
): ScenarioManifestEntry[] {
  const manifestPath = path.join(testInvoicesDir, 'scenarios.json');
  if (!existsSync(manifestPath)) {
    return [];
  }
  const raw = readFileSync(manifestPath, 'utf8');
  return ScenarioManifestEntrySchema.array().parse(JSON.parse(raw));
}

/**
 * Look up a bundled sample entry by scenario_id (e.g. "1") or file_name (e.g. "scenario-1.pdf").
 */
export function resolveSampleEntry(
  sampleKey: string,
  testInvoicesDir: string = DEFAULT_TEST_INVOICES_DIR,
): { entry: ScenarioManifestEntry; absolutePath: string } | null {
  const trimmed = sampleKey.trim();
  const entries = loadSampleManifest(testInvoicesDir);
  const found = entries.find((item) => item.scenario_id === trimmed || item.file_name === trimmed);
  if (!found) {
    return null;
  }

  const candidatePath = path.resolve(testInvoicesDir, found.file_name);
  if (
    !isWithinDir(candidatePath, testInvoicesDir) ||
    !existsSync(candidatePath) ||
    !isWithinDir(realpathSync(candidatePath), realpathSync(testInvoicesDir))
  ) {
    return null;
  }

  return {
    entry: found,
    absolutePath: realpathSync(candidatePath),
  };
}
