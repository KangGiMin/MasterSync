import { generateKeyPairSync } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { encryptedSnapshotSchema, osTypeSchema, type EncryptedWorkspaceSnapshot } from 'shared';
import type { AuthValidationError, RegistrationRequest } from 'shared/auth';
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

export class DesktopError extends Error {}

class AuthError extends DesktopError {
  constructor(readonly status: number, message: string) { super(message); }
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
    const messages: Record<number, string> = {
      400: '계정 입력값을 확인하세요.', 401: '로그인 정보 또는 등록 기기를 확인하세요.',
      409: '이미 등록된 이메일입니다. 로그인하세요.', 429: '잠시 후 다시 시도하세요.',
    };
    throw new AuthError(response.status, messages[response.status] ?? '서버가 계정 요청을 처리하지 못했습니다.');
  }
  return response.json();
}

export class SyncAccount {
  private socket?: Socket<SyncServerEvents, SyncClientEvents>;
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

      const device = existingDevice ? undefined : {
        ...deviceInfo,
        publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
      };
      const issued = credentialsSchema.parse(await post(input.serverUrl, '/auth/login', {
        ...auth, ...(existingDevice ? { deviceId: existingDevice } : { device }),
      }));
      await this.persistSession({ serverUrl: input.serverUrl, email: input.email, deviceId: issued.deviceId, deviceName }, issued.refreshToken);
      this.connect(issued.accessToken, issued.accessExpiresIn);
    });
  }

  signOut(): Promise<void> {
    return this.queue(async () => {
      await this.config.update({}, { refreshToken: null });
      this.disconnect();
      this.events.connection('signed-out', []);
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
    if (!result?.ok) throw new DesktopError('서버가 백업을 저장하지 못했습니다.');
    return noticeSchema.parse(result.data);
  }

  async pull(): Promise<{ envelope: EncryptedWorkspaceSnapshot; createdAt: string } | null> {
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
  }
}
