import { createApp } from './app.js';
import { readEnv } from './env.js';
import { openStorage } from './storage.js';

async function main() {
  const env = readEnv();
  const storage = await openStorage(env.DATABASE_URL, process.env.NODE_ENV !== 'production', env.DATABASE_SSL_CA);
  const app = createApp(storage.repository, env.JWT_SECRET, true);
  app.addHook('onClose', () => storage.close());
  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
  } catch {
    await app.close();
    throw new Error('HTTP listener could not start');
  }
  console.info(`[Storage Mode: ${storage.mode}]`);
  console.info(`Workspace Sync server listening on port ${env.PORT}`);

  function shutdown() {
    void app.close().catch(() => {
      console.error('Server shutdown failed');
      process.exitCode = 1;
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Server startup failed');
  process.exitCode = 1;
});
