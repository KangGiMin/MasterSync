import { createPool, databaseFromPool, initializeDatabase } from './db.js';
import { isMemoryUrl } from './env.js';
import { createMemoryRepository } from './memory-repository.js';
import { createPostgresRepository } from './postgres-repository.js';
import type { Repository } from './repository.js';

interface Storage {
  mode: 'In-Memory' | 'PostgreSQL';
  repository: Repository;
  close(): Promise<void>;
}

function memoryStorage(): Storage {
  return { mode: 'In-Memory', repository: createMemoryRepository(), close: async () => {} };
}

export async function openStorage(url: string, allowInMemory = true, ca?: string): Promise<Storage> {
  if (isMemoryUrl(url)) {
    if (!allowInMemory) throw new Error('Production requires a PostgreSQL DATABASE_URL');
    return memoryStorage();
  }

  const pool = createPool(url, { allowPlaintextLoopback: allowInMemory, ca });
  pool.on('error', () => console.error('Idle database connection failed'));
  let client;
  try {
    client = await pool.connect();
  } catch (cause) {
    await pool.end();
    if (!allowInMemory) throw new Error('PostgreSQL connection failed at startup', { cause });
    console.warn('PostgreSQL connection failed at startup. Using in-memory storage.');
    return memoryStorage();
  }

  try {
    await initializeDatabase((sql) => client.query(sql));
  } catch (cause) {
    client.release(true);
    await pool.end();
    throw new Error('PostgreSQL schema initialization failed', { cause });
  }
  client.release();
  return { mode: 'PostgreSQL', repository: createPostgresRepository(databaseFromPool(pool)), close: () => pool.end() };
}
