import { createHash, randomUUID } from 'node:crypto';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

const ISSUER = 'workspace-sync';
const ALGORITHM = 'HS256';
const ACCESS_SECONDS = 15 * 60;
const REFRESH_SECONDS = 30 * 24 * 60 * 60;

export const deviceIdSchema = z.uuidv4().toLowerCase();
const claimsSchema = z.object({
  sub: z.uuidv4(), device_id: deviceIdSchema, sid: z.uuidv4(), jti: z.uuidv4(), exp: z.int().positive(), iat: z.int().positive(),
});

export interface DeviceIdentity {
  userId: string;
  deviceId: string;
}

export interface SessionIdentity extends DeviceIdentity {
  sessionId: string;
}

export interface TokenIdentity extends SessionIdentity {
  expiresAt: number;
}

type TokenKind = 'access' | 'refresh';

export function hashRefreshToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function createTokenService(secret: string) {
  const key = new TextEncoder().encode(secret);

  function sign(identity: SessionIdentity, kind: TokenKind, issuedAt: number, expiresAt: number) {
    return new SignJWT({ device_id: identity.deviceId, sid: identity.sessionId })
      .setProtectedHeader({ alg: ALGORITHM, typ: `workspace-${kind}+jwt` })
      .setIssuer(ISSUER)
      .setAudience(`${ISSUER}:${kind}`)
      .setSubject(identity.userId)
      .setJti(randomUUID())
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .sign(key);
  }

  return {
    async issue(identity: SessionIdentity) {
      const issuedAt = Math.floor(Date.now() / 1000);
      const refreshExpiration = issuedAt + REFRESH_SECONDS;
      const [accessToken, refreshToken] = await Promise.all([
        sign(identity, 'access', issuedAt, issuedAt + ACCESS_SECONDS),
        sign(identity, 'refresh', issuedAt, refreshExpiration),
      ]);

      return {
        credentials: {
          deviceId: identity.deviceId,
          accessToken,
          refreshToken,
          accessExpiresIn: ACCESS_SECONDS,
          refreshExpiresIn: REFRESH_SECONDS,
        },
        refreshExpiration: new Date(refreshExpiration * 1000),
      };
    },

    async verify(token: string, kind: TokenKind): Promise<TokenIdentity | null> {
      const maxTokenAge = kind === 'access' ? ACCESS_SECONDS : REFRESH_SECONDS;
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: [ALGORITHM],
          issuer: ISSUER,
          audience: `${ISSUER}:${kind}`,
          typ: `workspace-${kind}+jwt`,
          requiredClaims: ['exp', 'iat', 'sub', 'jti', 'device_id', 'sid'],
          maxTokenAge,
        });
        const claims = claimsSchema.safeParse(payload);
        if (!claims.success) return null;
        const { sub, device_id, sid, exp, iat } = claims.data;
        return { userId: sub, deviceId: device_id, sessionId: sid, expiresAt: Math.min(exp, iat + maxTokenAge) * 1000 };
      } catch (error) {
        if (error instanceof errors.JOSEError) return null;
        throw error;
      }
    },
  };
}

export type TokenService = ReturnType<typeof createTokenService>;
