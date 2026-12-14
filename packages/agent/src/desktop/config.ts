import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { ACCOUNT_PASSWORD_MAX_LENGTH } from 'shared/auth';
import { bridgeSecretSchema } from 'shared/browser-bridge';
import { PathNormalizer } from 'shared/path-normalizer';
import { z } from 'zod';
import type { SettingsView } from './api.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
export const serverUrlSchema = z.string().trim().max(2048).transform((input, context) => {
  try {
    const url = new URL(input);
    const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
    if (allowed && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash) {
      return url.origin;
    }
  } catch { /* The input is reported as a validation issue. */ }
  context.issues.push({ code: 'custom', input, message: 'HTTPS 서버 주소 또는 로컬 HTTP 주소를 입력하세요.' });
  return z.NEVER;
});

export const preferencesSchema = z.strictObject({
  tabs: z.boolean(), terminals: z.boolean(), editors: z.boolean(), gitWip: z.boolean(),
});
export const preferenceChangeSchema = z.strictObject({ key: preferencesSchema.keyof(), enabled: z.boolean() });
const rootsSchema = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/u), z.string().min(1).max(4096))
  .refine((roots) => Object.keys(roots).length <= 32);
const deviceNameSchema = z.string('기기 이름을 입력하세요.').trim().min(1, '기기 이름을 입력하세요.')
  .max(128, '기기 이름은 128자 이하여야 합니다.');
export const settingsUpdateSchema = z.strictObject({
  deviceName: deviceNameSchema,
  workspaceRoots: rootsSchema,
  passphrase: z.string().max(1024).refine((value) => value.trim().length > 0).optional(),
});
export const signInSchema = z.strictObject({
  serverUrl: serverUrlSchema,
  email: z.string().trim().toLowerCase().max(254, '올바른 이메일 주소를 입력하세요.').pipe(z.email('올바른 이메일 주소를 입력하세요.')),
  password: z.string().min(1, '비밀번호를 입력하세요.').max(ACCOUNT_PASSWORD_MAX_LENGTH, `비밀번호는 ${ACCOUNT_PASSWORD_MAX_LENGTH}자 이하여야 합니다.`),
  deviceName: deviceNameSchema.optional(),
  register: z.boolean(),
});

const configSchema = z.strictObject({
  serverUrl: serverUrlSchema,
  deviceName: deviceNameSchema,
  email: z.email().optional(),
  deviceId: z.uuidv4().optional(),
  workspaceRoots: rootsSchema,
  preferences: preferencesSchema,
  encrypted: z.strictObject({
    passphrase: z.string().optional(), refreshToken: z.string().optional(), bridgeToken: z.string().optional(),
  }),
});

type Config = z.infer<typeof configSchema>;
type Secret = keyof Config['encrypted'];
type PublicConfig = Omit<Config, 'encrypted'>;
const secretNames: Secret[] = ['passphrase', 'refreshToken', 'bridgeToken'];

export interface SecretCodec {
  seal(value: string): Promise<string | null>;
  open(value: string): Promise<string>;
}

function defaults(): Config {
  let workspaceRoots: Record<string, string> = {};
  if (process.env.BROWSER_BRIDGE_ROOTS) {
    const entries = z.record(z.string(), z.string()).parse(JSON.parse(process.env.BROWSER_BRIDGE_ROOTS));
    workspaceRoots = rootsSchema.parse(Object.fromEntries(Object.entries(entries).map(([alias, root]) => [alias.toUpperCase(), root])));
    new PathNormalizer(workspaceRoots);
  }
  return {
    serverUrl: serverUrlSchema.parse(process.env.WORKSPACE_SYNC_SERVER_URL ?? 'http://127.0.0.1:3000'),
    deviceName: hostname().slice(0, 128) || '현재 기기',
    workspaceRoots,
    preferences: { tabs: true, terminals: true, editors: true, gitWip: false },
    encrypted: {},
  };
}

export class DesktopConfig {
  private tail = Promise.resolve();
  private readonly secrets: Partial<Record<Secret, string>> = {};
  readonly warnings: string[] = [];

  private constructor(private readonly file: string, private readonly codec: SecretCodec, private config: Config) {}

  static async load(directory: string, codec: SecretCodec): Promise<DesktopConfig> {
    const file = path.join(directory, 'config.json');
    let config: Config;
    try {
      config = configSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      new PathNormalizer(config.workspaceRoots);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw new Error('로컬 설정을 읽을 수 없습니다.');
      config = defaults();
    }

    const store = new DesktopConfig(file, codec, config);
    for (const key of secretNames) {
      const encrypted = config.encrypted[key];
      if (!encrypted) continue;
      try { store.secrets[key] = await codec.open(encrypted); }
      catch { store.warnings.push('OS 보안 저장소의 저장 값을 열 수 없습니다. 설정에서 다시 입력하세요.'); }
    }
    if (!bridgeSecretSchema.safeParse(store.secrets.bridgeToken).success) {
      const fromEnvironment = bridgeSecretSchema.safeParse(process.env.BROWSER_BRIDGE_TOKEN);
      const token = fromEnvironment.success ? fromEnvironment.data : randomBytes(32).toString('base64url');
      const saved = await store.update({}, { bridgeToken: token });
      if (!saved) store.warnings.push('OS 보안 저장소를 사용할 수 없어 브라우저 연결 토큰을 이번 실행 동안만 보관합니다.');
    }
    return store;
  }

  get view(): SettingsView {
    const { encrypted: _encrypted, ...publicConfig } = this.config;
    return { ...publicConfig, workspaceRoots: { ...publicConfig.workspaceRoots },
      preferences: { ...publicConfig.preferences }, passphraseConfigured: !!this.secrets.passphrase };
  }

  secret(key: Secret): string | undefined { return this.secrets[key]; }

  update(patch: Partial<PublicConfig> | ((current: PublicConfig) => Partial<PublicConfig>),
    changes: Partial<Record<Secret, string | null>> = {}): Promise<boolean> {
    const operation = this.tail.then(async () => {
      const changesToConfig = typeof patch === 'function' ? patch(this.view) : patch;
      const config = { ...this.config, ...changesToConfig, encrypted: { ...this.config.encrypted } };
      let persisted = true;
      for (const key of secretNames) {
        const value = changes[key];
        if (value === undefined) continue;
        const encrypted = value === null ? null : await this.codec.seal(value);
        if (encrypted) config.encrypted[key] = encrypted;
        else delete config.encrypted[key];
        if (value !== null && !encrypted) persisted = false;
      }
      const validated = configSchema.parse(config);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(validated, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temporary, this.file);
      } finally {
        await rm(temporary, { force: true });
      }
      this.config = validated;
      for (const key of secretNames) {
        const value = changes[key];
        if (value === null) delete this.secrets[key];
        else if (value !== undefined) this.secrets[key] = value;
      }
      return persisted;
    });
    this.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
