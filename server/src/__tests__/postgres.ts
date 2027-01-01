import { afterEach } from 'vitest';
import { createTestSchema } from './test-schema.js';

const cleanups: Array<() => Promise<void>> = [];

export async function testDatabaseUrl(): Promise<string> {
  const schema = await createTestSchema();
  cleanups.push(() => schema.drop());
  return schema.url;
}

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((drop) => drop()));
});
