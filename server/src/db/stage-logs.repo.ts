import { StageLogRecordSchema, type StageLogRecord, type StageName } from '@volt/shared';
import { OWNER_ID, type Database } from './connection.js';

export async function upsertStageRunning(
  db: Database,
  runId: string,
  stage: StageName,
  inputSnapshot: Record<string, unknown> | null,
  startedAt: string,
): Promise<StageLogRecord> {
  const { rows } = await db.query(
    `INSERT INTO stage_logs(owner_id,run_id,stage,status,input,started_at)
     VALUES ($1,$2,$3,'running',$4,$5)
     ON CONFLICT(owner_id,run_id,stage) DO UPDATE SET input=excluded.input, started_at=excluded.started_at
     WHERE stage_logs.status='running' RETURNING *`,
    [OWNER_ID, runId, stage, inputSnapshot, startedAt],
  );
  return StageLogRecordSchema.parse(rows[0]);
}

export interface CompleteStageLogParams {
  runId: string;
  stage: StageName;
  status: 'success' | 'failed' | 'skipped';
  output: Record<string, unknown> | null;
  error: string | null;
  endedAt: string;
  durationMs: number | null;
}

export async function completeStageLog(
  db: Database,
  params: CompleteStageLogParams,
): Promise<StageLogRecord> {
  const { rows } = await db.query(
    `UPDATE stage_logs SET status=$4,output=$5,error=$6,ended_at=$7,duration_ms=$8
     WHERE owner_id=$1 AND run_id=$2 AND stage=$3 AND status='running' RETURNING *`,
    [
      OWNER_ID,
      params.runId,
      params.stage,
      params.status,
      params.output,
      params.error,
      params.endedAt,
      params.durationMs,
    ],
  );
  if (!rows[0]) throw new Error('Cannot complete missing or finished stage log');
  return StageLogRecordSchema.parse(rows[0]);
}

export async function markRemainingStagesSkipped(
  db: Database,
  runId: string,
  stages: ReadonlyArray<StageName>,
  timestamp: string,
) {
  await db.query(
    `INSERT INTO stage_logs(owner_id,run_id,stage,status,started_at,ended_at,duration_ms)
     SELECT $1,$2,stage,'skipped',$4,$4,0 FROM unnest($3::text[]) AS stage
     ON CONFLICT DO NOTHING`,
    [OWNER_ID, runId, stages, timestamp],
  );
  return await listStageLogsByRunId(db, runId);
}

export async function listStageLogsByRunId(db: Database, runId: string): Promise<StageLogRecord[]> {
  const { rows } = await db.query(
    'SELECT * FROM stage_logs WHERE owner_id=$1 AND run_id=$2 ORDER BY id',
    [OWNER_ID, runId],
  );
  return StageLogRecordSchema.array().parse(rows);
}
