import type { FastifyInstance } from 'fastify';
import { encryptedSnapshotSchema } from 'shared';
import type { SnapshotNotice } from 'shared/realtime';
import { z } from 'zod';
import { requireAccessToken, type AccessAuthenticator } from './auth/middleware.js';
import type { DeviceIdentity } from './auth/tokens.js';
import type { Repository } from './repository.js';

const querySchema = z.strictObject({ before: z.uuidv4().optional() });
const idSchema = z.object({ id: z.uuidv4() });

export function registerSnapshotRoutes(
  app: FastifyInstance,
  repository: Repository,
  authenticate: AccessAuthenticator,
  announce: (identity: DeviceIdentity, snapshot: SnapshotNotice) => void,
) {
  const onRequest = requireAccessToken(authenticate);
  app.post('/snapshots', { onRequest }, async (request, reply) => {
    const parsed = encryptedSnapshotSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_snapshot_envelope' });

    const identity = request.identity!;
    const saved = await repository.saveSnapshot(identity, parsed.data);
    if (!saved) return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ error: 'invalid_access_token' });
    if (saved.inserted) announce(identity, saved.snapshot);
    const { id, createdAt } = saved.snapshot;
    return reply.code(201).send({ id, createdAt });
  });

  app.get('/snapshots', { onRequest }, async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    return repository.snapshotHistory(request.identity!.userId, parsed.data.before);
  });

  app.get('/snapshots/history', { onRequest }, async (request) => ({
    snapshots: await repository.snapshotNotices(request.identity!.userId),
  }));

  app.get('/snapshots/:id', { onRequest }, async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'invalid_request' });
    const snapshot = await repository.findSnapshot(request.identity!.userId, params.data.id);
    return snapshot ?? reply.code(404).send({ error: 'snapshot_not_found' });
  });
}
