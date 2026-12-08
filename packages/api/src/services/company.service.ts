import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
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

/** The longest lockActiveCompany waits for a company status change in progress. */
export const COMPANY_LOCK_WAIT_MS = 10_000;

/**
 * Options for a transaction that calls lockActiveCompany. Prisma's default
 * limit (5 s) would end the transaction before that wait does; this one
 * outlasts the wait and the work after it, so a long wait gets
 * lockActiveCompany's own answer.
 */
export const COMPANY_LOCK_TX_OPTIONS = { timeout: COMPANY_LOCK_WAIT_MS + 10_000 };

/** Postgres's code for a statement ended by its lock_timeout. */
const LOCK_NOT_AVAILABLE = '55P03';

function isLockWaitLimit(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2010' && (err.meta as { code?: unknown } | undefined)?.code === LOCK_NOT_AVAILABLE;
  }
  return err instanceof Prisma.PrismaClientUnknownRequestError &&
    err.message.includes(`code: "${LOCK_NOT_AVAILABLE}"`);
}

/**
 * Inside a transaction that issues a password-reset or account setup link:
 * takes a share lock on the company's row and says whether the company is
 * active, before the link is written. A suspension in progress holds that row
 * (setCompanyActive), so this waits for it to commit and then finds the
 * company suspended; a suspension that starts later waits for this
 * transaction to commit and then ends the link with the others
 * (endCompanySessions). Either way no link issued while the company is being
 * suspended outlives the suspension. Callers check the company without a
 * lock first, so a request from a company that is already suspended never
 * waits here.
 *
 * The wait lasts at most COMPANY_LOCK_WAIT_MS (the database's lock_timeout,
 * for this statement only); after that this throws a ConflictError (409, try
 * again) and the caller's transaction is rolled back. Run the transaction
 * with COMPANY_LOCK_TX_OPTIONS.
 */
export async function lockActiveCompany(tx: Prisma.TransactionClient, companyId: string): Promise<boolean> {
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${COMPANY_LOCK_WAIT_MS}ms`}, true)`;
  let rows: Array<{ active: number }>;
  try {
    rows = await tx.$queryRaw<Array<{ active: number }>>`
      SELECT 1 AS active FROM companies WHERE id = ${companyId} AND "isActive" FOR SHARE
    `;
  } catch (err) {
    if (isLockWaitLimit(err)) {
      throw new ConflictError('The company\'s status is being changed. Try again in a moment.');
    }
    throw err;
  }
  // Back to the session's own value for the rest of the caller's transaction.
  await tx.$executeRaw`SET LOCAL lock_timeout TO DEFAULT`;
  return rows.length > 0;
}

/**
 * Ends every session of a company's users, inside the suspension's
 * transaction. One statement locks the company's users in a fixed order (by
 * id, as setCompanyUserStatus locks its admins), bumps the session version of
 * each and returns the new versions, so the version recorded as ended is
 * exact for each user: every access and refresh token issued so far carries
 * an older version and is refused from now on (middleware/authenticate.ts,
 * auth.service.ts), also after a reactivation, and so does a token pair a
 * refresh mints while the suspension runs. Then the live refresh tokens are
 * revoked and the company's push devices removed, after the bump: a device
 * registration racing the suspension either committed before it (and is
 * removed here) or is refused afterwards (push.service.ts). The
 * password-reset and account setup links still outstanding are ended too
 * (marked used, as a deactivation does), so none issued before the
 * suspension works after a reactivation, and one being issued while it runs
 * is either ended here or refused (lockActiveCompany). A new link can be
 * requested or issued after the reactivation.
 */
async function endCompanySessions(tx: Prisma.TransactionClient, companyId: string): Promise<EndedSessions> {
  const now = new Date();
  const bumped = await tx.$queryRaw<Array<{ id: string; sessionVersion: number }>>`
    WITH locked AS (
      SELECT id FROM users WHERE "companyId" = ${companyId}
      ORDER BY id
      FOR NO KEY UPDATE
    )
    UPDATE users SET "sessionVersion" = users."sessionVersion" + 1
    FROM locked
    WHERE users.id = locked.id
    RETURNING users.id, users."sessionVersion"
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

/** How many times setCompanyActive runs its transaction at most (see below). */
const COMPANY_ACTIVE_ATTEMPTS = 3;
const COMPANY_ACTIVE_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 10_000,
  timeout: 30_000,
};

/**
 * When the database ended the transaction because of a deadlock (40P01) or a
 * serialization failure (40001), that code (or Prisma's P2034, its name for
 * either): the transaction was rolled back and may be run again. Null for any
 * other error. Prisma 5 reports these as P2010 with the database's code from
 * a raw query, and from a model query as an unknown request error whose text
 * carries the code.
 */
function lockConflictCode(err: unknown): string | null {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return 'P2034';
    const dbCode = (err.meta as { code?: unknown } | undefined)?.code;
    return err.code === 'P2010' && (dbCode === '40P01' || dbCode === '40001') ? dbCode : null;
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    return /\bcode: "(40P01|40001)"/.exec(err.message)?.[1] ?? null;
  }
  return null;
}

/** setCompanyActive's transaction, run again when the database ended it for a lock conflict. */
async function runCompanyActiveTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(work, COMPANY_ACTIVE_TX_OPTIONS);
    } catch (err) {
      const code = lockConflictCode(err);
      if (attempt >= COMPANY_ACTIVE_ATTEMPTS || code === null) throw err;
      console.warn(
        `[company] the company status change was rolled back by the database (${code}, a deadlock or ` +
        `serialization failure; attempt ${attempt} of ${COMPANY_ACTIVE_ATTEMPTS}); running it again`,
      );
    }
  }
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
 *
 * The transaction runs at READ COMMITTED with an explicit time limit. When
 * the database ends it because of a deadlock or a serialization failure
 * (another transaction locked some of the same rows in the other order, for
 * example a password reset or a user's deactivation at the same moment),
 * nothing of it was written and it runs again, up to COMPANY_ACTIVE_ATTEMPTS
 * times in all; the conditional update makes a repeat safe. Any other error,
 * a refusal such as ValidationError or NotFoundError included, is returned
 * at once.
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

  const changed = await runCompanyActiveTransaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new NotFoundError('Company');

    if (active) {
      // A deleted company keeps its row as a tombstone (slug deleted-<id>,
      // company-data.service.ts) and is never reactivated. Read with the row
      // lock: a reactivation that waited for a deletion sees its tombstone.
      const [row] = await tx.$queryRaw<Array<{ deleted: boolean }>>`
        SELECT "slug" = 'deleted-' || "id" AS "deleted" FROM "companies" WHERE "id" = ${companyId} FOR UPDATE`;
      if (row?.deleted) throw new ValidationError('A deleted company cannot be reactivated');
    }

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
