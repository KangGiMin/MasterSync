import { readFile } from 'node:fs/promises';
import pg from 'pg';

export interface Queryable {
  query<Row extends Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

export interface Database extends Queryable {
  transaction<T>(operation: (client: Queryable) => Promise<T>): Promise<T>;
}

export function createPool(connectionString: string) {
  const options: pg.PoolConfig = { connectionString, connectionTimeoutMillis: 5000 };
  if (connectionString.startsWith('postgresql://')) {
    const url = new URL(connectionString);
    // node-postgres lets URL SSL parameters replace the explicit ssl object.
    for (const parameter of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation']) {
      url.searchParams.delete(parameter);
    }
    options.connectionString = url.href;
    options.ssl = { rejectUnauthorized: false };
  }
  return new pg.Pool(options);
}

export async function initializeDatabase(execute: (sql: string) => Promise<unknown>): Promise<void> {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await execute(sql);
}

export function databaseFromPool(pool: pg.Pool): Database {
  return {
    query: (sql, parameters) => pool.query(sql, parameters),
    async transaction(operation) {
      const client = await pool.connect();
      let discardClient = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); }
        catch { discardClient = true; }
        throw error;
      } finally {
        client.release(discardClient);
      }
    },
  };
}
