import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { SnapshotNotice, StoredSnapshot } from 'shared/realtime';
import type { DeviceIdentity } from './auth/tokens.js';
import { RETAINED_SNAPSHOTS, SNAPSHOT_PAGE_SIZE, type DeviceRegistration, type RefreshSession, type Repository } from './repository.js';

interface User {
  email: string;
  passwordHash: string;
  createdAt: Date;
}

interface Device extends DeviceRegistration {
  userId: string;
  lastSeenAt: Date;
  session: RefreshSession;
}

function snapshotNotice({ id, sourceDeviceId, createdAt }: StoredSnapshot): SnapshotNotice {
  return { id, sourceDeviceId, createdAt };
}

export function createMemoryRepository(): Repository {
  const users = new Map<string, User>();
  const userIdsByEmail = new Map<string, string>();
  const devices = new Map<string, Device>();
  const snapshotsByUser = new Map<string, StoredSnapshot[]>();

  function findOwnedDevice({ userId, deviceId }: DeviceIdentity) {
    const device = devices.get(deviceId);
    return device?.userId === userId.toLowerCase() ? device : undefined;
  }

  // Each write completes synchronously before yielding, so checks and mutations are atomic in this process.
  return {
    async checkHealth() {},

    async createUser(email, passwordHash) {
      if (userIdsByEmail.has(email)) return null;
      const id = randomUUID();
      users.set(id, { email, passwordHash, createdAt: new Date() });
      userIdsByEmail.set(email, id);
      return id;
    },

    async findUser(email) {
      const id = userIdsByEmail.get(email);
      const user = id && users.get(id);
      return user ? { id, passwordHash: user.passwordHash } : null;
    },

    async startSession(identity, session, registration) {
      const { deviceId } = identity;
      const userId = identity.userId.toLowerCase();
      if (registration) {
        if (!users.has(userId) || devices.has(deviceId)) return false;
        devices.set(deviceId, { ...registration, userId, lastSeenAt: new Date(), session });
      } else {
        const device = findOwnedDevice(identity);
        if (!device) return false;
        device.lastSeenAt = new Date();
        device.session = session;
      }
      return true;
    },

    async rotateSession(identity, previousHash, session) {
      const device = findOwnedDevice(identity);
      const now = new Date();
      if (!device || device.session.expiresAt <= now || !timingSafeEqual(device.session.tokenHash, previousHash)) return false;
      device.lastSeenAt = now;
      device.session = session;
      return true;
    },

    async findDevice(identity) {
      const device = findOwnedDevice(identity);
      return device ? { deviceId: identity.deviceId, deviceName: device.deviceName, osType: device.osType } : null;
    },

    async saveSnapshot(identity, envelope) {
      if (!findOwnedDevice(identity)) return null;
      const userId = identity.userId.toLowerCase();
      const retained = snapshotsByUser.get(userId) ?? [];
      const previous = retained.find((snapshot) => snapshot.sourceDeviceId === identity.deviceId &&
        snapshot.encryptedPayload === envelope.encryptedPayload && snapshot.iv === envelope.iv && snapshot.authTag === envelope.authTag);
      if (previous) return { snapshot: snapshotNotice(previous), inserted: false };

      const snapshot = { ...envelope, id: randomUUID(), sourceDeviceId: identity.deviceId, createdAt: new Date().toISOString() };
      retained.unshift(snapshot);
      if (retained.length > RETAINED_SNAPSHOTS) retained.pop();
      snapshotsByUser.set(userId, retained);
      return { snapshot: snapshotNotice(snapshot), inserted: true };
    },

    async latestSnapshot(identity) {
      if (!findOwnedDevice(identity)) return null;
      const latest = snapshotsByUser.get(identity.userId.toLowerCase())?.[0];
      return latest ? { ...latest } : null;
    },

    async snapshotHistory(userId, before) {
      const retained = snapshotsByUser.get(userId.toLowerCase()) ?? [];
      const offset = before ? retained.findIndex((snapshot) => snapshot.id === before.toLowerCase()) + 1 : 0;
      if (before && offset === 0) return { snapshots: [], nextCursor: null };
      const end = offset + SNAPSHOT_PAGE_SIZE;
      const snapshots = retained.slice(offset, end).map((snapshot) => ({ ...snapshot }));
      return { snapshots, nextCursor: end < retained.length ? snapshots.at(-1)!.id : null };
    },
  };
}
