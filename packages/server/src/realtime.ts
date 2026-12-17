import type { FastifyInstance } from 'fastify';
import { encryptedSnapshotSchema, MAX_ENCRYPTED_PAYLOAD_LENGTH } from 'shared';
import {
  SYNC_NAMESPACE, type OnlineDevice, type SnapshotNotice, type SyncClientEvents,
  type SyncError, type SyncResult, type SyncServerEvents,
} from 'shared/realtime';
import { Server } from 'socket.io';
import { bearerToken, type AccessAuthenticator, type AccessSession } from './auth/middleware.js';
import type { DeviceIdentity } from './auth/tokens.js';
import type { Repository } from './repository.js';

type Acknowledge<T> = (result: SyncResult<T>) => void;
type SocketData = { identity: AccessSession };
const userRoom = (userId: string) => `user_${userId}`;
const deviceRoom = ({ userId, deviceId }: DeviceIdentity) => `device_${userId}_${deviceId}`;

export function attachRealtime(app: FastifyInstance, repository: Repository, authenticate: AccessAuthenticator) {
  const io = new Server<SyncClientEvents, SyncServerEvents, object, SocketData>(app.server, {
    serveClient: false,
    cors: { origin: true },
    maxHttpBufferSize: MAX_ENCRYPTED_PAYLOAD_LENGTH + 1024,
  });
  const namespace = io.of(SYNC_NAMESPACE);
  const inFlight = new Set<Promise<void>>();
  let closing = false;

  function announce(identity: DeviceIdentity, snapshot: SnapshotNotice) {
    namespace.to(userRoom(identity.userId)).except(deviceRoom(identity)).emit('snapshot:available', snapshot);
  }

  function broadcastPresence(room: string) {
    if (closing) return;
    const devices = new Map<string, OnlineDevice>();
    for (const id of namespace.adapter.rooms.get(room) ?? []) {
      const identity = namespace.sockets.get(id)?.data.identity;
      if (identity && identity.expiresAt > Date.now()) {
        const { deviceId, deviceName, osType } = identity;
        devices.set(deviceId, { deviceId, deviceName, osType });
      }
    }
    namespace.to(room).emit('devices:presence', [...devices.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId)));
  }

  async function revalidateDevice(identity: DeviceIdentity) {
    const ids = [...namespace.adapter.rooms.get(deviceRoom(identity)) ?? []];
    await Promise.allSettled(ids.map(async (id) => {
      const socket = namespace.sockets.get(id);
      if (!socket) return;
      try {
        if (await repository.findActiveDevice(socket.data.identity)) return;
      } catch { app.log.error('Socket session revalidation failed'); }
      socket.disconnect();
    }));
  }

  namespace.use(async (socket, next) => {
    try {
      if (closing) { next(new Error('internal_error')); return; }
      const token: unknown = socket.handshake.auth?.token ?? bearerToken(socket.handshake.headers.authorization);
      const identity = await authenticate(token);
      if (!identity) { next(new Error('invalid_access_token')); return; }
      if (closing) { next(new Error('internal_error')); return; }
      socket.data.identity = identity;
      next();
    } catch {
      app.log.error('Socket access verification failed');
      next(new Error('internal_error'));
    }
  });

  namespace.on('connection', (socket) => {
    const identity = socket.data.identity;
    const room = userRoom(identity.userId);
    if (closing || identity.expiresAt <= Date.now()) { socket.disconnect(); return; }

    const joined = (async () => {
      // Register in the device room before checking the session again to cover concurrent revocation.
      await socket.join(deviceRoom(identity));
      if (closing || !socket.connected || !await repository.findActiveDevice(identity)) { socket.disconnect(); return; }
      if (socket.connected) await socket.join(room);
    })();
    const expiration = setTimeout(() => socket.disconnect(), identity.expiresAt - Date.now());
    expiration.unref();
    socket.once('disconnect', () => {
      clearTimeout(expiration);
      broadcastPresence(room);
    });
    socket.on('error', () => { app.log.warn('Socket transport error'); });
    void joined.then(() => {
      if (socket.connected) broadcastPresence(room);
    }).catch(() => {
      app.log.error('Socket room join failed');
      socket.disconnect();
    });

    function fail<T>(ack: Acknowledge<T> | undefined, error: SyncError) {
      if (typeof ack === 'function') ack({ ok: false, error });
      else socket.emit('sync:error', { ok: false, error });
    }

    function execute<T>(ack: Acknowledge<T> | undefined, action: () => Promise<SyncResult<T>>) {
      if (closing) { fail(ack, 'internal_error'); return; }
      const task = (async () => {
        try {
          await joined;
          if (closing || !socket.connected) return;
          if (identity.expiresAt <= Date.now() || !await repository.findActiveDevice(identity)) {
            fail(ack, 'invalid_access_token');
            socket.disconnect();
            return;
          }
          if (closing || !socket.connected) return;
          const result = await action();
          if (!socket.connected) return;
          if (!result.ok) fail(ack, result.error);
          else if (typeof ack === 'function') ack(result);
        } catch {
          app.log.error('Socket request failed');
          fail(ack, 'internal_error');
        }
      })();
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task)).catch(() => socket.disconnect());
    }

    socket.on('snapshot:push', (envelope, ack) => {
      const parsed = encryptedSnapshotSchema.safeParse(envelope);
      if (!parsed.success) { fail(ack, 'invalid_snapshot_envelope'); return; }
      execute(ack, async () => {
        const saved = await repository.saveSnapshot(identity, parsed.data);
        if (!saved) return { ok: false, error: 'invalid_access_token' };
        if (saved.inserted) announce(identity, saved.snapshot);
        return { ok: true, data: saved.snapshot };
      });
    });

    socket.on('snapshot:pull_latest', (ack) => {
      if (typeof ack !== 'function') { fail(undefined, 'invalid_request'); return; }
      execute(ack, async () => ({ ok: true, data: await repository.latestSnapshot(identity) }));
    });
  });

  app.addHook('preClose', async () => {
    closing = true;
    namespace.disconnectSockets(true);
    io.engine.close();
    await Promise.allSettled(inFlight);
  });

  return { announce, revalidateDevice };
}
