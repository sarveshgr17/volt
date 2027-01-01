import type { RunRecord, StageName } from '@volt/shared';
import { transaction, type Database } from '../db/connection.js';
import { listRuns, updateRun } from '../db/runs.repo.js';
import {
  completeStageLog,
  listStageLogsByRunId,
  markRemainingStagesSkipped,
} from '../db/stage-logs.repo.js';
import { STAGE_ORDER } from './event-bus.js';
import type { PipelineQueue } from './queue.js';

export const INTERRUPTED_RUN_ERROR =
  'Server restarted while run was in progress; execution interrupted';

export interface RecoverySummary {
  failedRunningRunIds: string[];
  reenqueuedRunIds: string[];
}

async function listAllRunsByStatus(
  db: Database,
  status: 'queued' | 'running',
): Promise<RunRecord[]> {
  const collected: RunRecord[] = [];
  let page = 1;
  const pageSize = 100;

  while (true) {
    const result = await listRuns(db, { status, page, pageSize });
    collected.push(...result.items);
    if (collected.length >= result.total || result.items.length === 0) {
      break;
    }
    page += 1;
  }

  return collected.sort((a, b) => {
    const cmp = a.created_at.localeCompare(b.created_at);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

function computeElapsedMs(startedAt: string, endedAt: string): number | null {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return 0;
  }
  // Long outages can exceed PostgreSQL INTEGER. Preserve both timestamps.
  return endMs - startMs > 2_147_483_647 ? null : Math.max(0, endMs - startMs);
}

/**
 * Recover persisted interrupted state on startup before accepting HTTP traffic:
 * 1. Mark any 'running' runs as 'failed', finalizing open running stage_logs and skipping
 *    unstarted downstream stages while preserving completed stage logs.
 * 2. Re-enqueue any 'queued' runs in oldest-first FIFO order without duplicating entries.
 */
export async function recoverInterruptedRuns(
  db: Database,
  queue: PipelineQueue,
  now: () => string = () => new Date().toISOString(),
): Promise<RecoverySummary> {
  const timestamp = now();

  const { failedRunningRunIds, queuedRuns } = await transaction(db, async (db) => {
    const runningRuns = await listAllRunsByStatus(db, 'running');
    const failedRunningRunIds: string[] = [];

    for (const run of runningRuns) {
      if (queue.hasRun(run.id)) continue;
      const existingLogs = await listStageLogsByRunId(db, run.id);
      const seenStages = new Set<StageName>();

      for (const log of existingLogs) {
        seenStages.add(log.stage);
        if (log.status === 'running') {
          await completeStageLog(db, {
            runId: run.id,
            stage: log.stage,
            status: 'failed',
            output: null,
            error: INTERRUPTED_RUN_ERROR,
            endedAt:
              Date.parse(timestamp) < Date.parse(log.started_at) ? log.started_at : timestamp,
            durationMs: computeElapsedMs(log.started_at, timestamp),
          });
        }
      }

      const remainingStages = STAGE_ORDER.filter((stage) => !seenStages.has(stage));
      if (remainingStages.length > 0) {
        await markRemainingStagesSkipped(db, run.id, remainingStages, timestamp);
      }

      await updateRun(db, run.id, {
        status: 'failed',
        decision: null,
        risk_score: null,
        decision_reasons: null,
        billed_lines: null,
        error_message: INTERRUPTED_RUN_ERROR,
        completed_at: timestamp,
      });

      failedRunningRunIds.push(run.id);
    }

    const queuedRuns = await listAllRunsByStatus(db, 'queued');
    return { failedRunningRunIds, queuedRuns };
  });

  const reenqueuedRunIds = queuedRuns.map((run) => run.id).filter((id) => queue.enqueue(id));
  return { failedRunningRunIds, reenqueuedRunIds };
}
