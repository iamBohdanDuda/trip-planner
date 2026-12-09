import { MastraJwtAuth } from '@mastra/auth';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { env } from '../config/env';

export const mastraJwtAuth = new MastraJwtAuth({
  secret: env.MASTRA_JWT_SECRET,
  ...(env.MASTRA_JWT_ISSUER ? { issuer: env.MASTRA_JWT_ISSUER } : {}),
});

export type AuthenticatedUser = { id: string };

/**
 * Reads the verified JWT principal from the request context populated by the
 * Mastra server auth middleware. Never trust a userId supplied by the model.
 */
export const requireAuthenticatedUser = (requestContext?: RequestContext): AuthenticatedUser => {
  const user = getRequestUser(requestContext);

  if (!user?.id) {
    throw new Error('Unauthenticated request: a verified JWT user is required.');
  }

  return user;
};

export const assertQuoteOwnership = (actorId: string, quoteOwnerId: string): void => {
  if (!actorId || actorId !== quoteOwnerId) {
    throw new Error('Forbidden: quote does not belong to the authenticated user.');
  }
};
