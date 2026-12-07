import { FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { CompanySuspendedError, UnauthorizedError } from '../utils/errors';
import { prisma } from '../utils/prisma';
import { JwtPayload } from '../types';

function sendUnauthorized(reply: FastifyReply): void {
  const error = new UnauthorizedError('Invalid or expired token');
  reply.status(401).send({ error: error.message, code: error.code });
}

function sendCompanySuspended(reply: FastifyReply): void {
  const error = new CompanySuspendedError();
  reply.status(403).send({ error: error.message, code: error.code });
}

export type SessionStatus = 'current' | 'ended' | 'company_suspended';

/**
 * The query that finds the live user row behind an access token. The
 * company's suspension flag is part of the same WHERE clause (Prisma renders
 * the relation filter on companies inside the same SQL statement), so an
 * accepted request still costs one query and nothing is cached: a suspension
 * applies from the next request.
 */
export function currentSessionQuery(
  userId: string,
  companyId: string,
  sessionVersion: number,
): { where: Prisma.UserWhereInput; select: { id: true } } {
  return {
    where:  { id: userId, companyId, isActive: true, sessionVersion, company: { isActive: true } },
    select: { id: true },
  };
}

/**
 * Whether a verified access-token payload still belongs to a live session:
 * the user exists, is active, is in the token's company, the company is not
 * suspended, and the token's session version (`sv`) equals
 * users.sessionVersion. Shared by every route that accepts an access token
 * (this middleware and the live-updates stream).
 *
 * A valid access token outlives a deactivation by up to JWT_EXPIRES_IN
 * (default 15 min), so this is checked on every request. Ids are checked to
 * be strings first: an undefined id in a Prisma where clause would match any
 * row. Tokens signed before `sv` existed carry none and count as version 0; a
 * token from before the user's sessions were last invalidated never becomes
 * valid again, even if the account is reactivated while it is unexpired.
 */
export async function sessionStatus(payload: JwtPayload): Promise<SessionStatus> {
  if (typeof payload.sub !== 'string' || typeof payload.companyId !== 'string') {
    return 'ended';
  }
  const tokenVersion = payload.sv === undefined ? 0 : payload.sv;
  if (!Number.isSafeInteger(tokenVersion)) return 'ended';
  const live = await prisma.user.findFirst(currentSessionQuery(payload.sub, payload.companyId, tokenVersion));
  if (live !== null) return 'current';
  // Refused either way. Only now, on the refused path, ask whether the
  // session is otherwise valid and the company suspended, so its holder gets
  // a clear answer; every other caller still gets the plain 401.
  const suspended = await prisma.user.findFirst({
    where: {
      id: payload.sub, companyId: payload.companyId, isActive: true,
      sessionVersion: tokenVersion, company: { isActive: false },
    },
    select: { id: true },
  });
  return suspended !== null ? 'company_suspended' : 'ended';
}

export async function isSessionCurrent(payload: JwtPayload): Promise<boolean> {
  return (await sessionStatus(payload)) === 'current';
}

export interface AuthenticateOptions {
  /**
   * Also accept a session that is current except that its company is
   * suspended. Only for the routes that take access away, signing out and
   * removing a push device: they keep working during a suspension, so a
   * session ended or a device removed then stays ended or removed after the
   * company is reactivated. Default false: every other route refuses such a
   * session with 403 COMPANY_SUSPENDED. A session that has ended for any
   * other reason is refused with 401 either way.
   */
  allowSuspendedCompany?: boolean;
}

/** authenticate with options; `authenticateWith({})` behaves exactly like `authenticate`. */
export function authenticateWith(
  options: AuthenticateOptions,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const allowSuspendedCompany = options.allowSuspendedCompany === true;
  return async function authenticateWithOptions(request, reply) {
    await checkAccessToken(request, reply, allowSuspendedCompany);
  };
}

export async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  await checkAccessToken(request, reply, false);
}

async function checkAccessToken(
  request: FastifyRequest,
  reply: FastifyReply,
  allowSuspendedCompany: boolean,
): Promise<void> {
  let payload: JwtPayload;
  try {
    // jwtVerify decodes the token and sets request.user via the FastifyJWT augmentation.
    // We decode manually so we can map `sub` → `id`.
    payload = await request.jwtVerify<JwtPayload>();
  } catch {
    request.log.warn({ method: request.method, url: request.url }, 'JWT verification failed');
    sendUnauthorized(reply);
    return;
  }

  const status = await sessionStatus(payload);
  const accepted = status === 'current' || (status === 'company_suspended' && allowSuspendedCompany);
  if (!accepted) {
    if (status === 'company_suspended') {
      request.log.warn({ method: request.method, url: request.url }, 'Token of a suspended company');
      sendCompanySuspended(reply);
    } else {
      request.log.warn({ method: request.method, url: request.url }, 'Token for inactive or unknown user');
      sendUnauthorized(reply);
    }
    return;
  }

  // @fastify/jwt sets request.user to the raw payload; we remap sub → id
  (request as FastifyRequest & { user: unknown }).user = {
    id: payload.sub,
    email: payload.email,
    role: payload.role,
    companyId: payload.companyId,
    canViewFinance: payload.canViewFinance,
    sessionVersion: payload.sv === undefined ? 0 : payload.sv,
  };
}
