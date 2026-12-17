import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController } from 'fastify';
import { MAX_ENCRYPTED_PAYLOAD_LENGTH } from 'shared';
import { createAccessAuthenticator } from './auth/middleware.js';
import { registerAuthRoutes } from './auth/routes.js';
import { createTokenService } from './auth/tokens.js';
import type { Database } from './db.js';
import { createPostgresRepository } from './postgres-repository.js';
import { attachRealtime } from './realtime.js';
import type { Repository } from './repository.js';
import { registerSnapshotRoutes } from './snapshots.js';

export function createApp(storage: Repository | Database, jwtSecret: string, logger = false) {
  const repository = 'transaction' in storage ? createPostgresRepository(storage) : storage;
  const app = Fastify({
    logger, logController: new LogController({ disableRequestLogging: true }),
    trustProxy: true,
    routerOptions: { ignoreTrailingSlash: true, caseSensitive: false },
    bodyLimit: MAX_ENCRYPTED_PAYLOAD_LENGTH + 1024,
  });
  const tokens = createTokenService(jwtSecret);
  const authenticate = createAccessAuthenticator(repository, tokens);
  app.register(cors, { origin: true });
  app.decorateRequest('identity', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const encoding = request.headers['content-encoding'];
    if (request.method === 'POST' && encoding && encoding.toLowerCase() !== 'identity') {
      return reply.code(415).send({ error: 'unsupported_encoding' });
    }
  });
  app.setErrorHandler((error, request, reply) => {
    const status = typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined;
    switch (status) {
      case 400: return reply.code(400).send({ error: 'invalid_request' });
      case 413: return reply.code(413).send({ error: 'request_too_large' });
      case 415: return reply.code(415).send({ error: 'unsupported_encoding' });
      case 429: return reply.code(429).send({ error: 'too_many_requests' });
      default:
        request.log.error('HTTP request failed');
        return reply.code(500).send({ error: 'internal_error' });
    }
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }));
  app.get('/health', async (request, reply) => {
    try {
      await repository.checkHealth();
      return { status: 'ok' };
    } catch {
      request.log.warn('Database health check failed');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  const { announce, revalidateDevice } = attachRealtime(app, repository, authenticate);
  app.register(async (auth) => {
    await auth.register(rateLimit, { max: 20, timeWindow: 60_000, enableDraftSpec: true });
    registerAuthRoutes(auth, repository, tokens, authenticate, revalidateDevice);
  }, { prefix: '/auth' });

  registerSnapshotRoutes(app, repository, authenticate, announce);
  return app;
}
