/**
 * Requests in flight while a company is being suspended (setCompanyActive).
 *
 * Links: a password-reset or setup link being issued while the suspension
 * runs is either ended with the company's other links or not issued at all,
 * so none works after the reactivation; a request still waiting for the
 * suspension at the wait limit gets its own answer (the usual forgot-password
 * answer, or 409). Sessions and devices: a token pair minted by a refresh, or
 * a device registered, while the suspension runs does not outlive it. The
 * suspension itself runs again when the database ends its transaction
 * because of a deadlock or a write conflict, and only then.
 *
 * Links issued at the same moment as another request: a reset request whose
 * transaction fails gets the answer an unknown address gets; a reset request
 * waits for a deactivation in progress, and one that meets a deactivated
 * user gets that answer too, with no link; a reset request, or a link being
 * completed, and a setup link sent again for the same member both take the
 * member's row first and both complete; and a new member is refused when the
 * admin's session ended while the request was in flight.
 *
 * Each held case stops one side at a chosen point (a Prisma middleware waits
 * until the test lets it go on), so the interleaving is the same on every
 * run; the looped cases race the two sides freely.
 */
import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import {
  COMPANY_LOCK_TX_OPTIONS, COMPANY_LOCK_WAIT_MS, lockActiveCompany, setCompanyActive,
} from '../src/services/company.service';
import * as hash from '../src/utils/hash';
import { ValidationError } from '../src/utils/errors';
import { createTestCompany, createTestUser, clearDatabase, TestUser } from './helpers/fixtures';

const PASSWORD = 'TestPass1';
const NEW_PASSWORD = 'NewPass123!';
/** The answer to every forgot-password request, whether the address has an account or not. */
const GENERIC = 'If an account with that email exists, a reset link has been sent.';

let app: FastifyInstance;
let warned: string[] = [];

type Params = Prisma.MiddlewareParams;

/** The next Prisma operation to stop, set by holdAt. */
let pendingHold: {
  matches: (p: Params) => boolean;
  after: boolean;
  reached: () => void;
  released: Promise<void>;
} | null = null;

/** Operations to fail on purpose, set by failNext. */
let pendingFailure: { matches: (p: Params) => boolean; remaining: number; error: () => Error } | null = null;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  prisma.$use(async (params, next) => {
    const failure = pendingFailure;
    if (failure && failure.remaining > 0 && failure.matches(params)) {
      failure.remaining -= 1;
      throw failure.error();
    }
    const hold = pendingHold;
    if (hold && hold.matches(params)) {
      pendingHold = null;
      if (!hold.after) {
        hold.reached();
        await hold.released;
        return next(params);
      }
      const result = await next(params);
      hold.reached();
      await hold.released;
      return result;
    }
    return next(params);
  });
});

beforeEach(() => {
  warned = [];
  jest.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warned.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  pendingHold = null;
  pendingFailure = null;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

// ─── helpers ────────────────────────────────────────────────────────────────

interface Hold {
  /** Resolves once the operation has been reached (and, with `after`, has run). */
  reached: Promise<void>;
  /** Lets the held operation go on. */
  release: () => void;
}

/**
 * Stops the next Prisma operation that `matches`: before it runs, or with
 * `after` once it has run and before its result is returned. One operation.
 */
function holdAt(matches: (p: Params) => boolean, after = false): Hold {
  let reached!: () => void;
  const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  pendingHold = { matches, after, reached, released };
  return { reached: reachedPromise, release };
}

/** Makes the next `times` operations that `matches` fail with `error`. */
function failNext(matches: (p: Params) => boolean, times: number, error: () => Error): void {
  pendingFailure = { matches, remaining: times, error };
}

const writeConflict = () => new Prisma.PrismaClientKnownRequestError(
  'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
  { code: 'P2034', clientVersion: Prisma.prismaVersion.client },
);

/** The suspension's or reactivation's audit row write for this company. */
const companyAuditWrite = (companyId: string) => (p: Params) =>
  p.model === 'AuditLog' && p.action === 'create' &&
  p.args?.data?.entityType === 'company' && p.args?.data?.entityId === companyId;

/** Resolves with the statement once another connection is waiting for a lock. */
async function statementWaitingForALock(timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await prisma.$queryRaw<Array<{ query: string }>>`
      SELECT query FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
    `;
    if (rows.length > 0) return rows[0]!.query;
    if (Date.now() > deadline) throw new Error('no statement is waiting for a lock');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

let seq = 0;
async function newCompany(tag: string): Promise<{ companyId: string; admin: TestUser }> {
  seq += 1;
  const { company, admin } = await createTestCompany(app, `race-${tag}-${seq}`);
  return { companyId: company.id, admin };
}

async function newUser(companyId: string, tag: string): Promise<TestUser> {
  seq += 1;
  return createTestUser(app, companyId, 'viewer', `race-${tag}-${seq}`);
}

interface Session { accessToken: string; refreshToken: string }

async function signIn(email: string, password = PASSWORD): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  expect(res.statusCode).toBe(200);
  return { accessToken: res.json().accessToken, refreshToken: res.json().refreshToken };
}

function refresh(refreshToken: string) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
}

function me(accessToken: string) {
  return app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
}

function forgot(email: string) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/forgot-password', payload: { email } });
}

function resetWith(token: string) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/reset-password', payload: { token, password: NEW_PASSWORD } });
}

function createMember(adminAccessToken: string, email: string) {
  return app.inject({
    method: 'POST', url: '/api/v1/companies/me/users',
    headers: { authorization: `Bearer ${adminAccessToken}` },
    payload: { email, firstName: 'New', lastName: 'Member', role: 'finance_officer' },
  });
}

function reissue(adminAccessToken: string, userId: string) {
  return app.inject({
    method: 'POST', url: `/api/v1/companies/me/users/${userId}/setup-link`,
    headers: { authorization: `Bearer ${adminAccessToken}` },
  });
}

function setStatus(adminAccessToken: string, userId: string, isActive: boolean) {
  return app.inject({
    method: 'PATCH', url: `/api/v1/companies/me/users/${userId}/status`,
    headers: { authorization: `Bearer ${adminAccessToken}` },
    payload: { isActive },
  });
}

function registerDevice(accessToken: string, token: string) {
  return app.inject({
    method: 'POST', url: '/api/v1/notifications/push-token',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { token, platform: 'expo' },
  });
}

/** A member the admin added who has not signed in yet, with the setup link of their creation. */
async function pendingMember(adminAccessToken: string, tag: string): Promise<{ id: string; email: string }> {
  seq += 1;
  const email = `race-pending-${tag}-${seq}@test.com`;
  const res = await createMember(adminAccessToken, email);
  expect(res.statusCode).toBe(201);
  return { id: (res.json() as { user: { id: string } }).user.id, email };
}

const tokenOf = (link: string) => link.split('token=')[1]!;

/** Reset and setup links of the company's users that would still work. */
function liveLinks(companyId: string) {
  return prisma.passwordResetToken.count({
    where: { user: { companyId }, usedAt: null, expiresAt: { gt: new Date() } },
  });
}

function linkRows(userId: string) {
  return prisma.passwordResetToken.count({ where: { userId } });
}

function devices(userId: string) {
  return prisma.pushToken.count({ where: { userId } });
}

async function versionOf(userId: string): Promise<number> {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).sessionVersion;
}

function suspensionRows(companyId: string, reason: string) {
  return prisma.auditLog.findMany({
    where: {
      entityType: 'company', entityId: companyId,
      AND: [
        { changesAfter: { path: ['event'], equals: 'company_suspended' } },
        { changesAfter: { path: ['reason'], equals: reason } },
      ],
    },
  });
}

// ─── links being issued while the company is suspended ─────────────────────

describe('a link being issued while the company is suspended', () => {
  it('forgot password: a suspension that commits after the request\'s first check gets the same answer, and no link is created', async () => {
    const { companyId } = await newCompany('forgot-late');
    const u = await newUser(companyId, 'forgot-late');

    // Held after the lookup that found the company active.
    const hold = holdAt((p) => p.model === 'User' && p.action === 'findUnique' && p.args?.where?.email === u.email, true);
    const pending = forgot(u.email);
    try {
      await hold.reached;
      await setCompanyActive(companyId, false, 'During a reset request');
    } finally {
      hold.release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC });
    expect(await linkRows(u.id)).toBe(0);
    await setCompanyActive(companyId, true, 'Back');
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('forgot password: a suspension that starts while the link is being written waits for it, then ends it', async () => {
    const { companyId } = await newCompany('forgot-locked');
    const u = await newUser(companyId, 'forgot-locked');

    // Held inside the request's transaction, after its company check and
    // just before the link is written.
    const hold = holdAt((p) => p.model === 'PasswordResetToken' && p.action === 'create' && p.args?.data?.userId === u.id);
    const pending = forgot(u.email);
    let suspension: Promise<unknown> | undefined;
    try {
      await hold.reached;
      suspension = setCompanyActive(companyId, false, 'While a link is written');
      // The suspension waits for the request's lock on the company.
      expect(await statementWaitingForALock()).toMatch(/UPDATE "public"\."companies"/);
    } finally {
      hold.release();
    }
    const res = await pending;
    await suspension;

    expect(res.statusCode).toBe(200);
    const token = tokenOf((res.json() as { devLink: string }).devLink);
    const [row] = await suspensionRows(companyId, 'While a link is written');
    expect((row!.changesAfter as { linksEnded: number }).linksEnded).toBe(1);
    await setCompanyActive(companyId, true, 'Back');
    expect((await resetWith(token)).statusCode).toBe(401);
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('a new member: a suspension that commits after the request was authenticated refuses the member and the setup link', async () => {
    const { companyId, admin } = await newCompany('create-late');
    const session = await signIn(admin.email);
    const email = `race-create-late-${seq}@test.com`;

    // Held after the address check, before the slow hash and the transaction.
    const hold = holdAt((p) => p.model === 'User' && p.action === 'findUnique' && p.args?.where?.email === email, true);
    const pending = createMember(session.accessToken, email);
    try {
      await hold.reached;
      await setCompanyActive(companyId, false, 'During a new member');
    } finally {
      hold.release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('COMPANY_SUSPENDED');
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    await setCompanyActive(companyId, true, 'Back');
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('a setup link sent again: a request that waits for a suspension in progress is refused, and no link is created', async () => {
    const { companyId, admin } = await newCompany('reissue-wait');
    const session = await signIn(admin.email);
    const member = await pendingMember(session.accessToken, 'reissue-wait');

    // The suspension is held after it has locked the company and its users.
    const hold = holdAt((p) => p.model === 'RefreshToken' && p.action === 'updateMany' &&
      p.args?.where?.user?.companyId === companyId);
    const suspension = setCompanyActive(companyId, false, 'During a setup link');
    let pending: ReturnType<typeof reissue> | undefined;
    try {
      await hold.reached;
      pending = reissue(session.accessToken, member.id);
      await statementWaitingForALock();
    } finally {
      hold.release();
    }
    await suspension;
    const res = await pending!;

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('COMPANY_SUSPENDED');
    expect(await linkRows(member.id)).toBe(1); // only the creation's link, ended by the suspension
    await setCompanyActive(companyId, true, 'Back');
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('a setup link sent again: a request held while a suspension and a reactivation both commit is refused, as its session ended', async () => {
    const { companyId, admin } = await newCompany('reissue-ended');
    const session = await signIn(admin.email);
    const member = await pendingMember(session.accessToken, 'reissue-ended');

    // Held once authenticate has accepted the admin's session.
    const hold = holdAt((p) => p.model === 'User' && p.action === 'findFirst' &&
      p.args?.where?.id === admin.id && p.args?.where?.sessionVersion !== undefined, true);
    const pending = reissue(session.accessToken, member.id);
    try {
      await hold.reached;
      await setCompanyActive(companyId, false, 'Suspended and back');
      await setCompanyActive(companyId, true, 'Back');
    } finally {
      hold.release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(401);
    expect(await linkRows(member.id)).toBe(1);
    expect(await liveLinks(companyId)).toBe(0);
    // A new session issues one.
    const again = await signIn(admin.email);
    expect((await reissue(again.accessToken, member.id)).statusCode).toBe(200);
  });

  it('a request still waiting for a suspension in progress at the wait limit gets its own answer, and writes nothing', async () => {
    const { companyId, admin } = await newCompany('lock-limit');
    const session = await signIn(admin.email);
    const member = await pendingMember(session.accessToken, 'lock-limit');
    const u = await newUser(companyId, 'lock-limit');
    const email = `race-lock-limit-new-${seq}@test.com`;

    // The suspension is held after it has locked the company and its users,
    // for longer than the wait limit.
    const hold = holdAt((p) => p.model === 'RefreshToken' && p.action === 'updateMany' &&
      p.args?.where?.user?.companyId === companyId);
    const suspension = setCompanyActive(companyId, false, 'A slow suspension');
    let answers: Awaited<ReturnType<typeof forgot>>[] = [];
    let waited = 0;
    try {
      await hold.reached;
      const started = Date.now();
      answers = await Promise.all([
        forgot(u.email),
        reissue(session.accessToken, member.id),
        createMember(session.accessToken, email),
      ]);
      waited = Date.now() - started;
    } finally {
      hold.release();
    }
    await suspension;
    const [reset, reissued, created] = answers;

    // Answered at the wait limit, well before the transactions' own time limit.
    expect(waited).toBeGreaterThan(COMPANY_LOCK_WAIT_MS - 500);
    expect(waited).toBeLessThan(COMPANY_LOCK_WAIT_MS + 5_000);
    expect(reset!.statusCode).toBe(200);
    expect(reset!.json()).toEqual({ message: GENERIC });
    expect(warned).toContain(`[auth] password reset link not issued for userId=${u.id} (CONFLICT)`);
    for (const res of [reissued!, created!]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'CONFLICT', error: 'The company\'s status is being changed. Try again in a moment.',
      });
    }
    expect(await linkRows(u.id)).toBe(0);
    expect(await linkRows(member.id)).toBe(1); // the creation's, ended by the suspension
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    await setCompanyActive(companyId, true, 'Back');
    expect(await liveLinks(companyId)).toBe(0);
  }, 45_000);

  it('the wait limit applies to the company\'s lock only: the rest of the transaction has the usual setting', async () => {
    const { companyId } = await newCompany('lock-limit-scope');
    const [outside] = await prisma.$queryRaw<Array<{ value: string }>>`SELECT current_setting('lock_timeout') AS value`;
    const inside = await prisma.$transaction(async (tx) => {
      expect(await lockActiveCompany(tx, companyId)).toBe(true);
      return tx.$queryRaw<Array<{ value: string }>>`SELECT current_setting('lock_timeout') AS value`;
    }, COMPANY_LOCK_TX_OPTIONS);
    expect(inside[0]!.value).toBe(outside!.value);
  });

  it('links requested and issued while suspensions run never stay usable (looped)', async () => {
    const { companyId, admin } = await newCompany('links-loop');
    const resetUser = await newUser(companyId, 'links-loop');
    for (let i = 0; i < 3; i += 1) {
      const session = await signIn(admin.email);
      const member = await pendingMember(session.accessToken, `links-loop-${i}`);
      const [reset, created, reissued] = await Promise.all([
        forgot(resetUser.email),
        createMember(session.accessToken, `race-links-loop-new-${i}-${seq}@test.com`),
        reissue(session.accessToken, member.id),
        setCompanyActive(companyId, false, `Links loop ${i}`),
      ]);
      expect(reset.statusCode).toBe(200);
      expect([201, 401, 403]).toContain(created.statusCode);
      expect([200, 401, 403]).toContain(reissued.statusCode);
      // Issued before the suspension (and ended by it) or refused.
      expect(await liveLinks(companyId)).toBe(0);
      await setCompanyActive(companyId, true, `Links loop ${i} back`);
    }
  });
});

// ─── a link being issued at the same moment as another request ─────────────

describe('a link being issued at the same moment as another request', () => {
  it('forgot password: a deactivation that commits after the request\'s first check gets the same answer, and no link is created', async () => {
    const { companyId, admin } = await newCompany('forgot-deactivated');
    const session = await signIn(admin.email);
    const u = await newUser(companyId, 'forgot-deactivated');

    // Held after the lookup that found the user active.
    const hold = holdAt((p) => p.model === 'User' && p.action === 'findUnique' && p.args?.where?.email === u.email, true);
    const pending = forgot(u.email);
    try {
      await hold.reached;
      expect((await setStatus(session.accessToken, u.id, false)).statusCode).toBe(200);
    } finally {
      hold.release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC });
    expect(await linkRows(u.id)).toBe(0);
    // Nothing to use after a reactivation either.
    expect((await setStatus(session.accessToken, u.id, true)).statusCode).toBe(200);
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('forgot password: a deactivation in progress is waited for, then the request gets the same answer, and no link is created', async () => {
    const { companyId, admin } = await newCompany('forgot-deactivating');
    const session = await signIn(admin.email);
    const u = await newUser(companyId, 'forgot-deactivating');

    // The deactivation is held once it has ended the user's links, before it commits.
    const hold = holdAt((p) => p.model === 'PasswordResetToken' && p.action === 'updateMany' &&
      p.args?.where?.userId === u.id, true);
    const deactivation = setStatus(session.accessToken, u.id, false);
    let pending: ReturnType<typeof forgot> | undefined;
    let waiting = '';
    try {
      await hold.reached;
      pending = forgot(u.email);
      waiting = await statementWaitingForALock();
    } finally {
      hold.release();
    }
    expect((await deactivation).statusCode).toBe(200);
    const res = await pending!;

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC });
    expect(await linkRows(u.id)).toBe(0);
    // The request waited for the user's row.
    expect(waiting).toMatch(/users[\s\S]*FOR SHARE/);
    expect((await setStatus(session.accessToken, u.id, true)).statusCode).toBe(200);
    expect(await liveLinks(companyId)).toBe(0);
  });

  it('a setup link completed while the same member\'s link is sent again: both take the member\'s row first, so neither fails', async () => {
    const { admin } = await newCompany('complete-reissue');
    const session = await signIn(admin.email);
    seq += 1;
    const email = `race-complete-reissue-${seq}@test.com`;
    const created = await createMember(session.accessToken, email);
    expect(created.statusCode).toBe(201);
    const member = created.json() as { user: { id: string }; setupLink: string };
    const link = await prisma.passwordResetToken.findFirstOrThrow({ where: { userId: member.user.id } });

    // The completion is held once it has claimed the link; then the setup link is sent again.
    const hold = holdAt((p) => p.model === 'PasswordResetToken' && p.action === 'updateMany' &&
      p.args?.where?.id === link.id, true);
    const completion = resetWith(tokenOf(member.setupLink));
    let reissued: ReturnType<typeof reissue> | undefined;
    let waiting = '';
    try {
      await hold.reached;
      reissued = reissue(session.accessToken, member.user.id);
      waiting = await statementWaitingForALock();
    } finally {
      hold.release();
    }
    const [completed, again] = await Promise.all([completion, reissued!]);

    expect(completed.statusCode).toBe(200);
    // The member has chosen a password, so no new setup link is issued.
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('This user has already set a password. They can reset it themselves with "Forgot password"');
    // The re-issue waited for the member's row, before touching a link.
    expect(waiting).toMatch(/FOR UPDATE/);
    expect(await linkRows(member.user.id)).toBe(1);
    await signIn(email, NEW_PASSWORD);
  });

  it.each([
    ['a deadlock', '40P01', () => new Prisma.PrismaClientUnknownRequestError(
      'Error occurred during query execution: ConnectorError(ConnectorError { user_facing_error: None, ' +
      'kind: QueryError(PostgresError { code: "40P01", message: "deadlock detected", severity: "ERROR" }) })',
      { clientVersion: Prisma.prismaVersion.client },
    )],
    ['the transaction\'s time limit', 'P2028', () => new Prisma.PrismaClientKnownRequestError(
      'Transaction API error: Transaction already closed', { code: 'P2028', clientVersion: Prisma.prismaVersion.client },
    )],
    ['any other error', 'Error', () => new Error('not for the log')],
  ])('forgot password: %s inside the link\'s transaction gets the answer an unknown address gets, and changes nothing', async (_what, kind, error) => {
    const { companyId } = await newCompany('forgot-error');
    const u = await newUser(companyId, 'forgot-error');
    const first = await forgot(u.email);
    const firstToken = tokenOf((first.json() as { devLink: string }).devLink);

    // The request's last write fails, after its new link and the end of the first one.
    failNext((p) => p.model === 'AuditLog' && p.action === 'create' && p.args?.data?.userId === u.id &&
      p.args?.data?.changesAfter?.event === 'password_reset_requested', 1, error);
    const res = await forgot(u.email);
    const unknown = await forgot(`race-nobody-${seq}@test.com`);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(unknown.json());
    expect(res.json()).toEqual({ message: GENERIC });
    expect(warned.filter((w) => w.includes('[auth]')))
      .toEqual([`[auth] password reset link not issued for userId=${u.id} (${kind})`]);
    // Rolled back: no second link, and the first one still works.
    expect(await linkRows(u.id)).toBe(1);
    expect((await resetWith(firstToken)).statusCode).toBe(200);
  });

  it('forgot password and a setup link sent again for the same member at the same moment both complete, and the later link works', async () => {
    const { companyId, admin } = await newCompany('reset-reissue');
    const session = await signIn(admin.email);
    const member = await pendingMember(session.accessToken, 'reset-reissue');

    // The reset request is held once it has made its first change to the
    // member's links; then the setup link is sent again.
    const hold = holdAt((p) => p.model === 'PasswordResetToken' && (
      (p.action === 'create' && p.args?.data?.userId === member.id) ||
      (p.action === 'updateMany' && p.args?.where?.userId === member.id)), true);
    const reset = forgot(member.email);
    let reissued: ReturnType<typeof reissue> | undefined;
    let waiting = '';
    try {
      await hold.reached;
      reissued = reissue(session.accessToken, member.id);
      waiting = await statementWaitingForALock();
    } finally {
      hold.release();
    }
    const [resetRes, reissueRes] = await Promise.all([reset, reissued!]);

    expect(reissueRes.statusCode).toBe(200);
    expect(resetRes.statusCode).toBe(200);
    expect(warned.filter((w) => w.includes('[auth]'))).toEqual([]);
    // The second request waited for the member's row, before touching a link.
    expect(waiting).toMatch(/FOR UPDATE/);
    const resetToken = tokenOf((resetRes.json() as { devLink: string }).devLink);
    const setupToken = tokenOf((reissueRes.json() as { setupLink: string }).setupLink);
    expect(await liveLinks(companyId)).toBe(1);
    expect((await resetWith(resetToken)).statusCode).toBe(401);
    expect((await resetWith(setupToken)).statusCode).toBe(200);
  });

  it('a new member: the admin\'s password reset while the member\'s password is being hashed refuses the member, as the admin\'s session ended', async () => {
    const { companyId, admin } = await newCompany('create-reset');
    const session = await signIn(admin.email);
    const email = `race-create-reset-${seq}@test.com`;

    // The next hash is the new member's: held until the admin's password is reset.
    let hashing!: () => void;
    const reached = new Promise<void>((resolve) => { hashing = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const realHash = hash.hashPassword;
    jest.spyOn(hash, 'hashPassword').mockImplementationOnce(async (plain: string) => {
      hashing();
      await released;
      return realHash(plain);
    });
    const pending = createMember(session.accessToken, email);
    try {
      await reached;
      const link = await forgot(admin.email);
      expect((await resetWith(tokenOf((link.json() as { devLink: string }).devLink))).statusCode).toBe(200);
    } finally {
      release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(401);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    expect(await liveLinks(companyId)).toBe(0);
  });
});

// ─── sessions and devices while the company is suspended ───────────────────

describe('sessions and devices while the company is suspended', () => {
  it('a device registration that holds its user\'s lock makes the suspension wait, and the device is removed with the others', async () => {
    const { companyId } = await newCompany('device-locked');
    const u = await newUser(companyId, 'device-locked');
    const session = await signIn(u.email);

    // Held after it has checked the session under the user's lock, before the device is written.
    const hold = holdAt((p) => p.model === 'PushToken' && p.action === 'upsert');
    const pending = registerDevice(session.accessToken, 'ExponentPushToken[race-locked]');
    let suspension: Promise<unknown> | undefined;
    try {
      await hold.reached;
      suspension = setCompanyActive(companyId, false, 'While a device registers');
      expect(await statementWaitingForALock()).toMatch(/FOR NO KEY UPDATE/);
    } finally {
      hold.release();
    }
    const res = await pending;
    await suspension;

    expect(res.statusCode).toBe(204);
    expect(await devices(u.id)).toBe(0);
    const [row] = await suspensionRows(companyId, 'While a device registers');
    expect((row!.changesAfter as { pushDevicesRemoved: number }).pushDevicesRemoved).toBe(1);
  });

  it('a device registration racing a suspension never survives it (looped)', async () => {
    const { companyId } = await newCompany('device-loop');
    const u = await newUser(companyId, 'device-loop');
    for (let i = 0; i < 4; i += 1) {
      const session = await signIn(u.email);
      const [reg] = await Promise.all([
        registerDevice(session.accessToken, `ExponentPushToken[race-loop-${i}]`),
        setCompanyActive(companyId, false, `Devices loop ${i}`),
      ]);
      expect([204, 401]).toContain(reg.statusCode);
      // Registered before the suspension (and removed with it) or refused after.
      expect(await devices(u.id)).toBe(0);
      await setCompanyActive(companyId, true, `Devices loop ${i} back`);
    }
  });

  it('a token pair minted by a refresh that was mid-rotation when the suspension committed is refused, also after the reactivation', async () => {
    const { companyId } = await newCompany('refresh-held');
    const u = await newUser(companyId, 'refresh-held');
    const session = await signIn(u.email);

    // Held after it has rotated the token, just before it stores the new one.
    const hold = holdAt((p) => p.model === 'RefreshToken' && p.action === 'create' && p.args?.data?.userId === u.id);
    const pending = refresh(session.refreshToken);
    try {
      await hold.reached;
      await setCompanyActive(companyId, false, 'During a refresh');
    } finally {
      hold.release();
    }
    const res = await pending;

    expect(res.statusCode).toBe(200);
    const minted = res.json() as Session;
    expect((await me(minted.accessToken)).statusCode).toBe(401);
    expect((await refresh(minted.refreshToken)).statusCode).toBe(401);
    await setCompanyActive(companyId, true, 'Back');
    expect((await me(minted.accessToken)).statusCode).toBe(401);
    expect((await refresh(minted.refreshToken)).statusCode).toBe(401);
    // Presenting it ended nothing: a new session works.
    const again = await signIn(u.email);
    expect((await refresh(minted.refreshToken)).statusCode).toBe(401);
    expect((await me(again.accessToken)).statusCode).toBe(200);
  });

  it('a refresh racing a suspension never leaves a usable session, and is not taken for reuse (looped)', async () => {
    const { companyId } = await newCompany('refresh-loop');
    const u = await newUser(companyId, 'refresh-loop');
    for (let i = 0; i < 4; i += 1) {
      const session = await signIn(u.email);
      const [res] = await Promise.all([
        refresh(session.refreshToken),
        setCompanyActive(companyId, false, `Refresh loop ${i}`),
      ]);
      expect([200, 401]).toContain(res.statusCode);
      await setCompanyActive(companyId, true, `Refresh loop ${i} back`);
      if (res.statusCode === 200) {
        const minted = res.json() as Session;
        expect((await me(minted.accessToken)).statusCode).toBe(401);
        expect((await refresh(minted.refreshToken)).statusCode).toBe(401);
      }
      expect((await me(session.accessToken)).statusCode).toBe(401);
    }
    const reuse = await prisma.auditLog.count({
      where: { userId: u.id, changesAfter: { path: ['event'], equals: 'refresh_token_reuse_detected' } },
    });
    expect(reuse).toBe(0);
  });

  it('a password reset completing while the suspension runs: the suspension waits for the user\'s row, then both complete', async () => {
    const { companyId } = await newCompany('reset-suspension');
    const u = await newUser(companyId, 'reset-suspension');
    const linkRes = await forgot(u.email);
    const token = tokenOf((linkRes.json() as { devLink: string }).devLink);
    const before = await versionOf(u.id);

    // The reset holds the user's row and its link's, and is stopped before it
    // updates the user; the suspension then waits for the user's row.
    const hold = holdAt((p) => p.model === 'User' && p.action === 'update' && p.args?.where?.id === u.id);
    const reset = resetWith(token);
    let suspension: Promise<unknown> | undefined;
    try {
      await hold.reached;
      suspension = setCompanyActive(companyId, false, 'During a reset');
      expect(await statementWaitingForALock()).toMatch(/FOR NO KEY UPDATE/);
    } finally {
      hold.release();
    }

    expect((await reset).statusCode).toBe(200);
    expect(await suspension).toEqual({ companyId, isActive: false, changed: true });
    expect(warned.some((w) => w.includes('rolled back by the database'))).toBe(false);
    const rows = await suspensionRows(companyId, 'During a reset');
    expect(rows).toHaveLength(1);
    expect((rows[0]!.changesAfter as { linksEnded: number }).linksEnded).toBe(0);
    expect(await versionOf(u.id)).toBe(before + 2);
    await setCompanyActive(companyId, true, 'Back');
    await signIn(u.email, NEW_PASSWORD);
  });
});

// ─── the suspension's transaction is run again after a lock conflict ───────

describe('a suspension ended by a deadlock or a write conflict runs again', () => {
  it('a deactivation at the same moment: the suspension loses the deadlock on the users\' lock, runs again and both complete', async () => {
    const { companyId, admin } = await newCompany('deadlock-status');
    const session = await signIn(admin.email);
    // A member whose id sorts before the admin's: the suspension locks it
    // first, then waits for the admin's row, which the deactivation holds.
    seq += 1;
    const target = await prisma.user.create({
      data: {
        id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
        companyId, email: `race-deadlock-target-${seq}@test.com`,
        passwordHash: 'x', firstName: 'Low', lastName: 'Id', role: 'viewer',
      },
    });
    expect(target.id < admin.id).toBe(true);

    const hold = holdAt((p) => p.model === 'User' && p.action === 'update' && p.args?.where?.id === target.id);
    const deactivation = setStatus(session.accessToken, target.id, false);
    let suspension: Promise<unknown> | undefined;
    try {
      await hold.reached;
      suspension = setCompanyActive(companyId, false, 'Deadlock with a deactivation');
      expect(await statementWaitingForALock()).toMatch(/FOR NO KEY UPDATE/);
    } finally {
      hold.release();
    }

    expect((await deactivation).statusCode).toBe(200);
    expect(await suspension).toEqual({ companyId, isActive: false, changed: true });
    expect(warned.some((w) => w.includes('rolled back by the database (40P01'))).toBe(true);
    expect(await suspensionRows(companyId, 'Deadlock with a deactivation')).toHaveLength(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).isActive).toBe(false);
  });

  it('a write conflict reported once: the whole transaction runs again and its effects happen once', async () => {
    const { companyId, admin } = await newCompany('conflict-once');
    const session = await signIn(admin.email);
    const before = await versionOf(admin.id);
    const transactions = jest.spyOn(prisma, '$transaction');
    failNext(companyAuditWrite(companyId), 1, writeConflict);

    expect(await setCompanyActive(companyId, false, 'Conflict once'))
      .toEqual({ companyId, isActive: false, changed: true });

    expect(transactions).toHaveBeenCalledTimes(2);
    expect(warned.some((w) => w.includes('rolled back by the database (P2034'))).toBe(true);
    for (const call of transactions.mock.calls) {
      expect(call[1]).toEqual({ isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 30_000 });
    }
    expect(await suspensionRows(companyId, 'Conflict once')).toHaveLength(1);
    expect(await versionOf(admin.id)).toBe(before + 1);
    expect((await me(session.accessToken)).statusCode).toBe(401);
  });

  it('runs at most three times, and never again after a refusal', async () => {
    const { companyId, admin } = await newCompany('conflict-limit');
    const before = await versionOf(admin.id);
    const transactions = jest.spyOn(prisma, '$transaction');

    failNext(companyAuditWrite(companyId), 3, writeConflict);
    await expect(setCompanyActive(companyId, false, 'Three conflicts')).rejects.toMatchObject({ code: 'P2034' });
    expect(transactions).toHaveBeenCalledTimes(3);

    transactions.mockClear();
    failNext(companyAuditWrite(companyId), 1, () => new ValidationError('refused by the test'));
    await expect(setCompanyActive(companyId, false, 'A refusal')).rejects.toBeInstanceOf(ValidationError);
    expect(transactions).toHaveBeenCalledTimes(1);

    transactions.mockClear();
    await expect(setCompanyActive('00000000-0000-0000-0000-000000000000', false, 'Unknown'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(transactions).toHaveBeenCalledTimes(1);

    // A deleted company's tombstone (company-data.service.ts) is never reactivated: refused once, not run again.
    const { companyId: tombstoneId } = await newCompany('conflict-tombstone');
    await prisma.company.update({ where: { id: tombstoneId }, data: { slug: `deleted-${tombstoneId}`, isActive: false } });
    transactions.mockClear();
    await expect(setCompanyActive(tombstoneId, true, 'Back'))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'A deleted company cannot be reactivated' });
    expect(transactions).toHaveBeenCalledTimes(1);

    // Nothing was written by any of them.
    expect((await prisma.company.findUniqueOrThrow({ where: { id: companyId } })).isActive).toBe(true);
    expect(await versionOf(admin.id)).toBe(before);
    expect(await prisma.auditLog.count({ where: { entityType: 'company', entityId: companyId } })).toBe(0);
  });
});
