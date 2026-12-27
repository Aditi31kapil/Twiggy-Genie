import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';
import { createMockDb } from './mock.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const hasDatabaseConfig = Boolean(process.env['SQL_HOST']?.trim());

export const createPool = () => {
  if (!hasDatabaseConfig) {
    return {
      query: async () => ({ rows: [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      end: async () => {},
      on: () => {},
    } as unknown as Pool;
  }

  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });

    global._postgresPool.on('error', (err) => {
      console.warn('SQL pool idle client closed (will reconnect on next query):', err.message);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
let db: NodePgDatabase<typeof schema>;
if (hasDatabaseConfig) {
  db = drizzle(pool, { schema });
} else {
  console.warn('[AI Studio] Database not connected (SQL_HOST not set) — using in-memory mock seeded from bundled JSON.');
  db = createMockDb() as unknown as NodePgDatabase<typeof schema>;
}

export { db, pool };
