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

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const sslParameters = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation'];

interface PostgresSecurity {
  allowPlaintextLoopback?: boolean;
  ca?: string;
}

export function createPool(connectionString: string, { allowPlaintextLoopback = false, ca }: PostgresSecurity = {}) {
  const url = new URL(connectionString);
  const sslMode = process.env.PGSSLMODE;
  const plaintext = allowPlaintextLoopback && url.protocol === 'postgres:' &&
    loopbackHosts.has(url.hostname.toLowerCase()) && !url.searchParams.has('host') &&
    ca === undefined && (!sslMode || sslMode === 'disable') &&
    !sslParameters.some((parameter) => url.searchParams.has(parameter));

  // node-postgres lets URL SSL parameters replace the explicit ssl object.
  for (const parameter of sslParameters) url.searchParams.delete(parameter);

  return new pg.Pool({
    connectionString: url.href,
    connectionTimeoutMillis: 5000,
    ssl: plaintext ? false : { rejectUnauthorized: true, ca },
  });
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
