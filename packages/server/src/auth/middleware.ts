import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OnlineDevice } from 'shared/realtime';
import type { Repository } from '../repository.js';
import type { TokenIdentity, TokenService } from './tokens.js';

export type AccessSession = TokenIdentity & OnlineDevice;

declare module 'fastify' {
  interface FastifyRequest {
    identity: AccessSession | null;
  }
}

export function bearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer ([\w.-]{1,4096})$/iu.exec(authorization ?? '')?.[1];
}

export function createAccessAuthenticator(repository: Pick<Repository, 'findActiveDevice'>, tokens: TokenService) {
  return async (token: unknown): Promise<AccessSession | null> => {
    if (typeof token !== 'string' || !/^[\w.-]{1,4096}$/u.test(token)) return null;
    const identity = await tokens.verify(token, 'access');
    if (!identity) return null;
    const device = await repository.findActiveDevice(identity);
    return device && identity.expiresAt > Date.now() ? { ...identity, ...device } : null;
  };
}

export type AccessAuthenticator = ReturnType<typeof createAccessAuthenticator>;

export function requireAccessToken(authenticate: AccessAuthenticator) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = await authenticate(bearerToken(request.headers.authorization));
    if (!identity) {
      return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ error: 'invalid_access_token' });
    }
    request.identity = identity;
  };
}
