import type { RunRecord } from '@volt/shared';
import type { Database } from '../../db/connection.js';
import { getPdf } from '../../db/uploaded-files.repo.js';
import { validatePdfBuffer, type ValidatedPdfIntake } from '../../services/intake-files.js';

export interface IntakeStageResult {
  validated: ValidatedPdfIntake;
  outputSnapshot: Record<string, unknown>;
}

/**
 * Stage 1 (intake): validate PDF bytes/magic header/encryption/page limits,
 * verify the digest of the stored source.
 */
export async function runIntakeStage(db: Database, run: RunRecord): Promise<IntakeStageResult> {
  const file = await getPdf(db, run.uploaded_file_id);
  if (!file) throw new Error('Stored invoice unavailable');
  const validated = await validatePdfBuffer(file.content, {
    maxUploadSizeMb: run.settings_snapshot.max_upload_size_mb,
    maxPages: run.settings_snapshot.max_pages,
  });

  if (validated.sha256 !== run.file_hash || validated.sha256 !== file.sha256.toString('hex')) {
    throw new Error('Stored invoice failed digest verification');
  }

  return {
    validated,
    outputSnapshot: {
      file_name: run.file_name,
      origin: run.origin,
      byte_size: validated.byteSize,
      page_count: validated.pageCount,
      sha256: validated.sha256,
    },
  };
}
