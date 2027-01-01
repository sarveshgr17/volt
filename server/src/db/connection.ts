import pg, { type Pool, type PoolClient } from 'pg';

// Single private development workspace until M3 supplies the authenticated identity.
export const OWNER_ID = '00000000-0000-4000-8000-000000000001';
export type Database = Pool | PoolClient;
export type DbPool = Pool;

export function safeInteger(value: string | bigint | number): number {
  if (typeof value === 'string' && !/^-?\d+$/.test(value)) {
    throw new RangeError('Expected a decimal integer');
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new RangeError('Expected a safe integer');
  }
  const integer = BigInt(value);
  if (integer < BigInt(Number.MIN_SAFE_INTEGER) || integer > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Database integer exceeds the safe JSON range');
  }
  return Number(integer);
}

export function openDatabase(databaseUrl: string): Pool {
  const url = new URL(databaseUrl);
  if (url.hostname.endsWith('.neon.tech') || url.searchParams.get('sslmode') === 'require') {
    url.searchParams.set('sslmode', 'verify-full');
  }
  const types = new pg.TypeOverrides();
  types.setTypeParser(pg.types.builtins.INT8, safeInteger);
  types.setTypeParser(pg.types.builtins.DATE, (value) => value);
  types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => new Date(value).toISOString());
  const pool = new pg.Pool({
    connectionString: url.href,
    types,
    max: 5,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', () => console.error('[volt] Idle PostgreSQL connection lost'));
  return pool;
}

// Nested repository calls participate in the caller's transaction on the same client.
export async function transaction<T>(
  db: Database,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if ('release' in db) return work(db);
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
