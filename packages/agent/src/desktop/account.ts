import { generateKeyPairSync } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { encryptedSnapshotSchema, osTypeSchema, type EncryptedWorkspaceSnapshot } from 'shared';
import { registeredDeviceSchema, type AuthValidationError, type DeviceRevocation, type RegistrationRequest } from 'shared/auth';
import { SYNC_NAMESPACE, type OnlineDevice, type SnapshotNotice, type SyncClientEvents, type SyncServerEvents } from 'shared/realtime';
import { z } from 'zod';
import type { ConnectionStatus, SignInInput } from './api.js';
import type { DesktopConfig } from './config.js';

const credentialsSchema = z.object({
  deviceId: z.uuidv4(), accessToken: z.string().min(1), refreshToken: z.string().min(1),
  accessExpiresIn: z.int().positive(),
});
const authValidationErrorSchema = z.object({
  error: z.literal('invalid_request'), message: z.string().min(1),
}) satisfies z.ZodType<AuthValidationError>;
const presenceSchema = z.array(z.object({ deviceId: z.uuidv4(), deviceName: z.string(), osType: osTypeSchema }));
const noticeSchema = z.object({ id: z.uuidv4(), sourceDeviceId: z.uuidv4(), createdAt: z.iso.datetime() });
const snapshotSchema = encryptedSnapshotSchema.extend(noticeSchema.shape);

export class DesktopError extends Error {}
export class SnapshotRejected extends DesktopError {}

class AuthError extends DesktopError {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

interface AccountEvents {
  connection(status: ConnectionStatus, devices: OnlineDevice[]): void;
  available(notice: SnapshotNotice): void;
  warning(message: string): void;
}

async function post(serverUrl: string, endpoint: string, body: unknown) {
  let response: Response;
  try {
    response = await fetch(new URL(endpoint, serverUrl), {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
  } catch { throw new DesktopError('서버에 연결할 수 없습니다. 주소와 서버 상태를 확인하세요.'); }
  if (!response.ok) {
    if (response.status === 400) {
      const detail = authValidationErrorSchema.safeParse(await response.json().catch(() => undefined));
      if (detail.success) throw new AuthError(400, detail.data.message);
    }
    if (response.status === 401) {
      const detail = z.object({ error: z.string() }).safeParse(await response.json().catch(() => undefined));
      if (detail.success && detail.data.error === 'device_unavailable') {
        throw new AuthError(401, '이 기기로 로그인할 수 없습니다.', detail.data.error);
      }
    }
    const messages: Record<number, string> = {
      400: '계정 입력값을 확인하세요.', 401: '로그인 정보 또는 등록 기기를 확인하세요.',
      409: '이미 등록된 이메일입니다. 로그인하세요.', 429: '잠시 후 다시 시도하세요.',
    };
    throw new AuthError(response.status, messages[response.status] ?? '서버가 계정 요청을 처리하지 못했습니다.');
  }
  return response.status === 204 ? undefined : response.json();
}

export class SyncAccount {
  private socket?: Socket<SyncServerEvents, SyncClientEvents>;
  private accessToken?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();
  private closed = false;

  constructor(private readonly config: DesktopConfig, private readonly events: AccountEvents) {}

  resume() { return this.queue(() => this.refresh()); }

  signIn(input: SignInInput): Promise<void> {
    return this.queue(async () => {
      const view = this.config.view;
      const existingDevice = !input.register && input.serverUrl === view.serverUrl && input.email === view.email
        ? view.deviceId : undefined;
      const auth = { email: input.email, password: input.password };
      const deviceName = existingDevice ? view.deviceName : input.deviceName ?? view.deviceName;
      const osType = osTypeSchema.safeParse(process.platform);
      if (!osType.success) throw new DesktopError('이 기기의 운영체제는 계정 연결을 지원하지 않습니다.');
      const deviceInfo = { deviceName, osType: osType.data };
      if (input.register) {
        const registration: RegistrationRequest = { ...auth, ...deviceInfo };
        await post(input.serverUrl, '/auth/register', registration);
      }

      const registerDevice = () => post(input.serverUrl, '/auth/login', {
        ...auth, device: { ...deviceInfo, publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) },
      });
      // Only explicit password login can enroll a new device after the previous ID is revoked.
      const credentials = existingDevice
        ? await post(input.serverUrl, '/auth/login', { ...auth, deviceId: existingDevice }).catch((error) => {
          if (error instanceof AuthError && error.code === 'device_unavailable') return registerDevice();
          throw error;
        })
        : await registerDevice();
      const issued = credentialsSchema.parse(credentials);
      await this.persistSession({ serverUrl: input.serverUrl, email: input.email, deviceId: issued.deviceId, deviceName }, issued.refreshToken);
      this.connect(issued.accessToken, issued.accessExpiresIn);
    });
  }

  signOut(): Promise<void> {
    return this.queue(async () => {
      const { serverUrl, deviceId } = this.config.view;
      const refreshToken = this.config.secret('refreshToken');
      await this.config.update({}, { refreshToken: null });
      this.disconnect();
      this.events.connection('signed-out', []);
      if (deviceId && refreshToken) {
        try { await post(serverUrl, '/auth/logout', { deviceId, refreshToken }); }
        catch { throw new DesktopError('이 기기에서는 로그아웃했지만 서버 세션 폐기를 확인하지 못했습니다. 연결된 다른 기기의 설정에서 이 기기의 접속을 해제하세요.'); }
      }
    });
  }

  async registeredDevices() {
    const response = await this.authenticatedRequest('/auth/devices');
    if (!response.ok) throw new DesktopError('등록 기기 목록을 불러오지 못했습니다. 연결과 로그인 상태를 확인하세요.');
    return z.object({ devices: z.array(registeredDeviceSchema) }).parse(await response.json()).devices;
  }

  async revokeDevice({ deviceId, password }: DeviceRevocation) {
    return this.queue(async () => {
      const response = await this.authenticatedRequest(`/auth/devices/${encodeURIComponent(deviceId)}/revoke`, { password });
      if (response.status === 403) throw new DesktopError('계정 비밀번호를 확인하세요.');
      if (response.status === 429) throw new DesktopError('요청이 많습니다. 잠시 후 다시 시도하세요.');
      if (!response.ok) throw new DesktopError('기기 접속을 해제하지 못했습니다. 연결과 로그인 상태를 확인하세요.');
    });
  }

  ensureOnline() {
    if (!this.socket?.connected) throw new DesktopError('서버 연결을 확인한 뒤 다시 시도하세요.');
    return this.socket;
  }

  async push(envelope: EncryptedWorkspaceSnapshot): Promise<SnapshotNotice> {
    const socket = this.ensureOnline();
    const result = await socket.timeout(12_000).emitWithAck('snapshot:push', envelope).catch(() => {
      throw new DesktopError('백업 저장 응답을 받지 못했습니다. 연결을 확인하세요.');
    });
    if (!result?.ok) {
      if (result?.error === 'invalid_snapshot_envelope' || result?.error === 'invalid_request') {
        throw new SnapshotRejected('서버가 대기 중인 백업을 거부했습니다. 대기열에 보관했습니다.');
      }
      throw new DesktopError('서버가 백업을 저장하지 못했습니다.');
    }
    return noticeSchema.parse(result.data);
  }

  async snapshotHistory(): Promise<SnapshotNotice[]> {
    const result = await this.getSnapshots('/snapshots/history');
    return z.object({ snapshots: z.array(noticeSchema).max(20) }).parse(result).snapshots;
  }

  async pull(snapshotId?: string): Promise<{ envelope: EncryptedWorkspaceSnapshot; createdAt: string } | null> {
    if (snapshotId !== undefined) {
      const data = await this.getSnapshots(`/snapshots/${encodeURIComponent(snapshotId)}`);
      if (data === null) return null;
      const { encryptedPayload, iv, authTag, createdAt } = snapshotSchema.parse(data);
      return { envelope: { encryptedPayload, iv, authTag }, createdAt };
    }
    const result = await this.ensureOnline().timeout(12_000).emitWithAck('snapshot:pull_latest').catch(() => {
      throw new DesktopError('최근 백업 응답을 받지 못했습니다. 연결을 확인하세요.');
    });
    if (!result?.ok) throw new DesktopError('서버가 최근 백업을 반환하지 못했습니다.');
    if (result.data === null) return null;
    const { encryptedPayload, iv, authTag, createdAt } = result.data;
    return { envelope: encryptedSnapshotSchema.parse({ encryptedPayload, iv, authTag }), createdAt: z.iso.datetime().parse(createdAt) };
  }

  close() {
    this.closed = true;
    this.disconnect();
  }

  private async getSnapshots(endpoint: string): Promise<unknown> {
    this.ensureOnline();
    const response = await this.authenticatedRequest(endpoint);
    if (response.status === 404) return null;
    if (!response.ok) throw new DesktopError('서버에서 백업을 불러오지 못했습니다.');
    return response.json();
  }

  private async authenticatedRequest(endpoint: string, body?: object): Promise<Response> {
    const token = this.accessToken;
    if (!token) throw new DesktopError('서버에 다시 로그인하세요.');
    return fetch(new URL(endpoint, this.config.view.serverUrl), {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(12_000),
    }).catch(() => { throw new DesktopError('서버에 연결할 수 없습니다. 연결 상태를 확인하세요.'); });
  }

  private queue(operation: () => Promise<void>) {
    const next = this.tail.then(async () => { if (!this.closed) await operation(); });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async persistSession(patch: { deviceId: string; email?: string; serverUrl?: string; deviceName?: string }, refreshToken: string) {
    if (!await this.config.update(patch, { refreshToken })) {
      this.events.warning('이 기기의 OS 보안 저장소를 사용할 수 없어 로그인은 이번 실행 동안만 유지됩니다.');
    }
  }

  private async refresh() {
    const refreshToken = this.config.secret('refreshToken');
    const { deviceId, serverUrl } = this.config.view;
    if (!refreshToken || !deviceId) { this.events.connection('signed-out', []); return; }
    if (!this.socket?.connected) this.events.connection('connecting', []);
    try {
      const tokens = credentialsSchema.parse(await post(serverUrl, '/auth/refresh', { deviceId, refreshToken }));
      if (this.closed) return;
      await this.persistSession({ deviceId: tokens.deviceId }, tokens.refreshToken);
      this.connect(tokens.accessToken, tokens.accessExpiresIn);
    } catch (error) {
      if (this.closed) return;
      if (error instanceof AuthError && error.status === 401) {
        this.disconnect();
        await this.config.update({}, { refreshToken: null });
        this.events.connection('signed-out', []);
        this.events.warning('로그인 세션이 만료되었거나 폐기되었습니다. 다시 로그인하세요.');
        return;
      }
      if (!this.socket?.connected) this.events.connection('offline', []);
      this.schedule(30_000);
    }
  }

  private connect(accessToken: string, lifetime: number) {
    if (this.closed) return;
    this.disconnect();
    const client: Socket<SyncServerEvents, SyncClientEvents> = io(this.config.view.serverUrl + SYNC_NAMESPACE, {
      auth: { token: accessToken }, autoConnect: false, forceNew: true, timeout: 8000,
    });
    this.socket = client;
    this.accessToken = accessToken;
    this.events.connection('connecting', []);
    client.on('connect', () => this.events.connection('online', []));
    client.on('connect_error', (error) => {
      this.events.connection('offline', []);
      if (error.message === 'invalid_access_token') this.schedule(1000);
    });
    client.on('disconnect', (reason) => {
      this.events.connection('offline', []);
      if (reason === 'io server disconnect') this.schedule(1000);
    });
    client.on('devices:presence', (devices) => {
      const parsed = presenceSchema.safeParse(devices);
      if (parsed.success) this.events.connection('online', parsed.data.filter(({ deviceId }) => deviceId !== this.config.view.deviceId));
    });
    client.on('snapshot:available', (data) => {
      const parsed = noticeSchema.safeParse(data);
      if (parsed.success) this.events.available(parsed.data);
    });
    client.connect();
    this.schedule(Math.max(1000, (lifetime - 60) * 1000));
  }

  private schedule(milliseconds: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.resume().catch(() => this.events.warning('로그인 갱신 상태를 저장하지 못했습니다.')); }, milliseconds);
    this.timer.unref();
  }

  private disconnect() {
    clearTimeout(this.timer);
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = undefined;
    this.accessToken = undefined;
  }
}
