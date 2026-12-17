import { createPublicKey, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { osTypeSchema } from 'shared';
import {
  ACCOUNT_PASSWORD_MAX_LENGTH, deviceRevocationSchema, REGISTRATION_PASSWORD_MIN_LENGTH,
  type AuthValidationError, type RegistrationRequest,
} from 'shared/auth';
import { z } from 'zod';
import type { Repository } from '../repository.js';
import { requireAccessToken, type AccessAuthenticator } from './middleware.js';
import { hashPassword, verifyPassword } from './password.js';
import { deviceIdSchema, hashRefreshToken, type DeviceIdentity, type TokenService } from './tokens.js';

const invalidBody = '계정 요청 형식이 올바르지 않습니다.';
const invalidEmail = '올바른 이메일 주소를 입력하세요.';
const requiredPassword = '비밀번호를 입력하세요.';
const email = z.string(invalidEmail).trim().toLowerCase().max(254, invalidEmail).pipe(z.email(invalidEmail));
const password = z.string(requiredPassword).max(ACCOUNT_PASSWORD_MAX_LENGTH, `비밀번호는 ${ACCOUNT_PASSWORD_MAX_LENGTH}자 이하여야 합니다.`);
const deviceName = z.string('기기 이름을 입력하세요.').trim().min(1, '기기 이름을 입력하세요.')
  .max(128, '기기 이름은 128자 이하여야 합니다.');
const osType = z.enum(osTypeSchema.options, '지원하는 기기 운영체제는 win32와 darwin입니다.');
const registerBody = z.strictObject({
  email,
  password: password.min(REGISTRATION_PASSWORD_MIN_LENGTH, `비밀번호는 ${REGISTRATION_PASSWORD_MIN_LENGTH}자 이상이어야 합니다.`),
  deviceName: deviceName.optional(),
  osType: osType.optional(),
}, invalidBody) satisfies z.ZodType<RegistrationRequest>;
const invalidPublicKey = '기기 공개키 형식이 올바르지 않습니다.';
const publicKey = z.string(invalidPublicKey).trim().max(8192, invalidPublicKey)
  .regex(/^-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----$/u, invalidPublicKey)
  .refine((pem) => {
    try {
      createPublicKey(pem);
      return true;
    } catch {
      return false;
    }
  }, invalidPublicKey);
const loginBody = z.strictObject({
  email,
  password: password.min(1, requiredPassword),
  deviceId: deviceIdSchema.optional(),
  device: z.strictObject({ deviceName, osType, publicKey }, '기기 정보 형식이 올바르지 않습니다.').optional(),
}, invalidBody).refine(({ deviceId, device }) => Boolean(deviceId) !== Boolean(device), '기기 ID 또는 신규 기기 정보 중 하나를 입력하세요.');
const refreshBody = z.strictObject({
  deviceId: deviceIdSchema,
  refreshToken: z.string('갱신 토큰 형식이 올바르지 않습니다.').min(1, '갱신 토큰을 입력하세요.')
    .max(4096, '갱신 토큰 형식이 올바르지 않습니다.'),
}, invalidBody);
const deviceParams = z.object({ deviceId: deviceIdSchema });
const revokeBody = deviceRevocationSchema.pick({ password: true });

function validationFailure(error: z.ZodError): AuthValidationError {
  return { error: 'invalid_request', message: error.issues[0].message };
}

export function registerAuthRoutes(
  router: FastifyInstance, repository: Repository, tokens: TokenService, authenticate: AccessAuthenticator,
  revalidateDevice: (identity: DeviceIdentity) => Promise<void>,
) {
  const options = { bodyLimit: 16 * 1024 };
  const onRequest = requireAccessToken(authenticate);

  router.post('/register', options, async (request, response) => {
    const parsed = registerBody.safeParse(request.body);
    if (!parsed.success) {
      return response.code(400).send(validationFailure(parsed.error));
    }

    const { email, password } = parsed.data;
    const passwordHash = await hashPassword(password);
    const userId = await repository.createUser(email, passwordHash);
    if (!userId) {
      return response.code(409).send({ error: 'email_in_use' });
    }
    return response.code(201).send({ userId });
  });

  router.post('/login', options, async (request, response) => {
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success) {
      return response.code(400).send(validationFailure(parsed.error));
    }

    const input = parsed.data;
    const user = await repository.findUser(input.email);
    const validPassword = await verifyPassword(input.password, user?.passwordHash);
    if (!user || !validPassword) {
      return response.code(401).send({ error: 'invalid_credentials' });
    }

    const deviceId = input.deviceId ?? randomUUID();
    const identity = { userId: user.id, deviceId, sessionId: randomUUID() };
    const issued = await tokens.issue(identity);
    const started = await repository.startSession(identity, {
      tokenHash: hashRefreshToken(issued.credentials.refreshToken), expiresAt: issued.refreshExpiration,
    }, input.device);
    if (!started) {
      return response.code(401).send({ error: 'device_unavailable' });
    }
    if (input.deviceId) await revalidateDevice(identity);
    return response.send(issued.credentials);
  });

  router.post('/refresh', options, async (request, response) => {
    const parsed = refreshBody.safeParse(request.body);
    if (!parsed.success) {
      return response.code(400).send(validationFailure(parsed.error));
    }

    const { deviceId, refreshToken } = parsed.data;
    const identity = await tokens.verify(refreshToken, 'refresh');
    if (!identity || identity.deviceId !== deviceId) {
      return response.code(401).send({ error: 'invalid_refresh_token' });
    }

    const issued = await tokens.issue(identity);
    const rotated = await repository.rotateSession(identity, hashRefreshToken(refreshToken), {
      tokenHash: hashRefreshToken(issued.credentials.refreshToken), expiresAt: issued.refreshExpiration,
    });
    if (!rotated) {
      return response.code(401).send({ error: 'invalid_refresh_token' });
    }
    return response.send(issued.credentials);
  });

  router.post('/logout', options, async (request, response) => {
    const parsed = refreshBody.safeParse(request.body);
    if (!parsed.success) return response.code(400).send(validationFailure(parsed.error));
    const { deviceId, refreshToken } = parsed.data;
    const identity = await tokens.verify(refreshToken, 'refresh');
    if (identity?.deviceId === deviceId) {
      await repository.endSession(identity);
      await revalidateDevice(identity);
    }
    // Termination is idempotent, including after refresh expiry or replacement.
    return response.code(204).send();
  });

  router.get('/devices', { onRequest }, async (request) => ({
    devices: await repository.listDevices(request.identity!.userId),
  }));

  router.post('/devices/:deviceId/revoke', { ...options, onRequest }, async (request, response) => {
    const params = deviceParams.safeParse(request.params);
    const confirmation = revokeBody.safeParse(request.body);
    if (!params.success || !confirmation.success) return response.code(400).send({ error: 'invalid_request' });
    const actor = request.identity!;
    const { deviceId } = params.data;
    if (deviceId === actor.deviceId) return response.code(409).send({ error: 'use_logout' });
    const passwordHash = await repository.findPasswordHash(actor.userId);
    if (!await verifyPassword(confirmation.data.password, passwordHash)) {
      return response.code(403).send({ error: 'invalid_credentials' });
    }
    const result = actor.expiresAt <= Date.now() ? 'invalid_session' : await repository.revokeDevice(actor, deviceId);
    if (result === 'invalid_session') {
      return response.code(401).send({ error: 'invalid_access_token' });
    }
    if (result === 'not_found') return response.code(404).send({ error: 'device_not_found' });
    await revalidateDevice({ userId: actor.userId, deviceId });
    return response.code(204).send();
  });
}
