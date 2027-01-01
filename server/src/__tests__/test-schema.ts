import { randomUUID } from 'node:crypto';
import '../config/env.js';
import { openDatabase } from '../db/connection.js';

function testUrl(): URL {
  const configured = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!configured) throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database');
  const url = new URL(configured);
  if (
    process.env.NODE_ENV === 'production' ||
    (!process.env.TEST_DATABASE_URL && !/test/i.test(url.pathname))
  ) {
    throw new Error('Refusing to use a non-test DATABASE_URL. Set TEST_DATABASE_URL explicitly.');
  }
  return url;
}

// Each fixture gets an independent schema, even when a test opens several apps.
// Reopening the returned URL preserves the fixture for restart assertions.
export async function createTestSchema() {
  const url = testUrl();
  const schema = 'volt_test_' + randomUUID().replaceAll('-', '');
  const databaseUrl = url.href;
  const pool = openDatabase(databaseUrl);
  try {
    await pool.query('CREATE SCHEMA ' + schema);
  } finally {
    await pool.end();
  }
  url.searchParams.set('options', '-c search_path=' + schema);
  return {
    url: url.href,
    async drop() {
      const cleanup = openDatabase(databaseUrl);
      try {
        await cleanup.query('DROP SCHEMA ' + schema + ' CASCADE');
      } finally {
        await cleanup.end();
      }
    },
  };
}
