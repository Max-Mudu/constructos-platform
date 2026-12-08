import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { NotFoundError, ValidationError } from '../utils/errors';
import { RequestUser } from '../types';
import { closeCompanyClients } from './event-emitter.service';

const MAX_SUSPENSION_REASON_LENGTH = 500;
const MAX_SUSPENSION_META_LENGTH = 200;

export interface SetCompanyActiveResult {
  companyId: string;
  isActive:  boolean;
  /** false when the company was already in the requested state (nothing written). */
  changed:   boolean;
}

/** Who made the change and from where; both optional, both recorded in the audit row. */
export interface SetCompanyActiveMeta {
  /** The operator's name, e.g. the account that ran the operator command. */
  operator?: string;
  /** Where the change came from, e.g. 'operator-cli'. */
  source?: string;
}

/** A trimmed meta value, or undefined when absent or empty. */
function metaText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(name + ' must be text');
  const text = value.trim();
  if (text.length > MAX_SUSPENSION_META_LENGTH) {
    throw new ValidationError(name + ' must be at most ' + MAX_SUSPENSION_META_LENGTH + ' characters');
  }
  return text.length > 0 ? text : undefined;
}

/** What a suspension ended; recorded in its audit row. */
interface EndedSessions {
  /** Live refresh tokens revoked: one per signed-in browser or phone. */
  sessionsEnded: number;
  /** Devices registered for notifications that were removed. */
  pushDevicesRemoved: number;
  /** Password-reset and account setup links that were unused and unexpired, now ended. */
  linksEnded: number;
  /**
   * For each user of the company, the session version the suspension ended.
   * A refresh token from it that is presented later is refused without
   * touching the sessions started after a reactivation (auth.service.ts).
   */
  sessionVersionsEnded: Record<string, number>;
}

/**
 * Ends every session of a company's users, inside the suspension's
 * transaction. One statement bumps the session version of every user of the
 * company and returns the new versions, so the version recorded as ended is
 * exact for each user: every access and refresh token issued so far carries
 * an older version and is refused from now on (middleware/authenticate.ts,
 * auth.service.ts), also after a reactivation. Then the live refresh tokens
 * are revoked and the company's push devices removed, after the bump: a
 * device registration racing the suspension either committed before it (and
 * is removed here) or is refused afterwards (push.service.ts). The
 * password-reset and account setup links still outstanding are ended too
 * (marked used, as a deactivation does), so none issued before the
 * suspension works after a reactivation; a new one can be requested or
 * issued then.
 */
async function endCompanySessions(tx: Prisma.TransactionClient, companyId: string): Promise<EndedSessions> {
  const now = new Date();
  const bumped = await tx.$queryRaw<Array<{ id: string; sessionVersion: number }>>`
    UPDATE users SET "sessionVersion" = "sessionVersion" + 1
    WHERE "companyId" = ${companyId}
    RETURNING id, "sessionVersion"
  `;
  const revoked = await tx.refreshToken.updateMany({
    where: { user: { companyId }, revokedAt: null, expiresAt: { gt: now } },
    data:  { revokedAt: now },
  });
  const removed = await tx.pushToken.deleteMany({ where: { companyId } });
  const links = await tx.passwordResetToken.updateMany({
    where: { user: { companyId }, usedAt: null, expiresAt: { gt: now } },
    data:  { usedAt: now },
  });

  const sessionVersionsEnded: Record<string, number> = {};
  for (const user of bumped) sessionVersionsEnded[user.id] = user.sessionVersion - 1;
  return {
    sessionsEnded:      revoked.count,
    pushDevicesRemoved: removed.count,
    linksEnded:         links.count,
    sessionVersionsEnded,
  };
}

/**
 * Suspend (active = false) or reactivate (active = true) a company. For the
 * command-line operator tool only: no API route calls it, so no company user,
 * a company admin included, can suspend or reactivate a company.
 *
 * Suspending ends every session of the company's users and their
 * outstanding password-reset and account setup links, and removes the
 * devices registered for notifications, in the same transaction as the
 * change and its audit row (endCompanySessions). No other data is deleted.
 * While the company is suspended, sign-in, token refresh and password reset
 * or setup links of its users are refused with COMPANY_SUSPENDED
 * (auth.service.ts), as is a request with a token that is otherwise still
 * current (middleware/authenticate.ts); its devices are sent no
 * notifications (push.service.ts); a new live-update stream is refused and
 * an open one closes at its next session check (events.routes.ts).
 *
 * Reactivating restores access, and everyone signs in again; the app then
 * registers the device again. A reset or setup link is requested or issued
 * again. Entries a phone kept while it could not send them stay on the phone
 * and are sent once the same user has signed in again.
 *
 * The change, the reason, the optional meta (operator, source) and, for a
 * suspension, how many sessions, links and devices it ended are written to
 * the audit log in the same transaction. A call that does not change the
 * state writes nothing and ends nothing.
 */
export async function setCompanyActive(
  companyId: string,
  active: boolean,
  reason: string,
  meta?: SetCompanyActiveMeta,
): Promise<SetCompanyActiveResult> {
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new ValidationError('A company id is required');
  }
  if (typeof active !== 'boolean') {
    throw new ValidationError('active must be true or false');
  }
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length === 0) {
    throw new ValidationError('A reason is required');
  }
  if (why.length > MAX_SUSPENSION_REASON_LENGTH) {
    throw new ValidationError('The reason must be at most ' + MAX_SUSPENSION_REASON_LENGTH + ' characters');
  }
  if (meta !== undefined && meta !== null && typeof meta !== 'object') {
    throw new ValidationError('meta must be an object');
  }
  const operator = metaText(meta?.operator, 'operator');
  const source = metaText(meta?.source, 'source');

  const changed = await prisma.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new NotFoundError('Company');

    // Conditional update: of two concurrent identical calls, one changes the
    // state and writes the audit row; the other finds nothing to change.
    const updated = await tx.company.updateMany({
      where: { id: companyId, isActive: !active },
      data:  { isActive: active },
    });
    if (updated.count === 0) return false;

    const ended = active ? undefined : await endCompanySessions(tx, companyId);

    await tx.auditLog.create({
      data: {
        companyId,
        userRole:      'operator',
        action:        'update',
        entityType:    'company',
        entityId:      companyId,
        changesBefore: { isActive: !active },
        changesAfter:  {
          isActive: active,
          event:    active ? 'company_reactivated' : 'company_suspended',
          reason:   why,
          ...(operator !== undefined && { operator }),
          ...(source !== undefined && { source }),
          ...(ended !== undefined && {
            sessionsEnded:        ended.sessionsEnded,
            pushDevicesRemoved:   ended.pushDevicesRemoved,
            linksEnded:           ended.linksEnded,
            sessionVersionsEnded: ended.sessionVersionsEnded,
          }),
        },
      },
    });
    return true;
  });

  // Closes the company's streams that this process holds. The operator
  // command runs in a process of its own, which holds none: the API's open
  // streams are not reached from here and each closes at its next heartbeat,
  // which re-checks the session (within about 25 s, events.routes.ts).
  if (changed && !active) closeCompanyClients(companyId);
  return { companyId, isActive: active, changed };
}

export interface UpdateCompanyInput {
  name?: string;
  country?: string;
  currency?: string;
  timezone?: string;
}

export async function getCompany(companyId: string) {
  const company = await prisma.company.findFirst({
    where: { id: companyId, isActive: true },
    select: {
      id: true,
      name: true,
      slug: true,
      country: true,
      currency: true,
      timezone: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  if (!company) throw new NotFoundError('Company');
  return company;
}

export async function updateCompany(
  companyId: string,
  input: UpdateCompanyInput,
  actor: RequestUser,
) {
  const before = await getCompany(companyId);

  const updated = await prisma.company.update({
    where: { id: companyId },
    data: {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.country !== undefined && { country: input.country }),
      ...(input.currency !== undefined && { currency: input.currency }),
      ...(input.timezone !== undefined && { timezone: input.timezone }),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      country: true,
      currency: true,
      timezone: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  await prisma.auditLog.create({
    data: {
      companyId,
      userId: actor.id,
      userEmail: actor.email,
      userRole: actor.role,
      action: 'update',
      entityType: 'company',
      entityId: companyId,
      changesBefore: before as object,
      changesAfter: updated as object,
    },
  });

  return updated;
}
