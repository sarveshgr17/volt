import type { Database } from './connection.js';

export interface StartupVerificationResult {
  checkedAt: string;
}

export async function verifyDatabaseStartup(db: Database): Promise<StartupVerificationResult> {
  const result = await db.query<{ checked_at: string }>('SELECT now() AS checked_at');
  return { checkedAt: result.rows[0].checked_at };
}

export async function checkDatabaseReadHealth(db: Database): Promise<{ ok: boolean }> {
  try {
    const result = await db.query<{ ok: number }>('SELECT 1 AS ok');
    return { ok: result.rows[0]?.ok === 1 };
  } catch {
    return { ok: false };
  }
}
