/**
 * What happens around midnight at one moment in one company: self check-in,
 * closing, labour, attendance and an entry sent late. Used by
 * pay-period-midnight.test.ts; it has no jest dependency, so the same steps
 * can also be run by a plain script with the process in another time zone.
 */
import { FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';

/** Moments around midnight: EAT is UTC+3, so 21:00Z is 00:00 in Nairobi. */
export const MOMENTS = [
  { at: '2026-11-25T20:59:00.000Z', nairobi: '2026-11-25', utc: '2026-11-25' }, // 23:59 EAT
  { at: '2026-11-25T21:00:00.000Z', nairobi: '2026-11-26', utc: '2026-11-25' }, // 00:00 EAT
  { at: '2026-11-25T22:30:00.000Z', nairobi: '2026-11-26', utc: '2026-11-25' }, // 01:30 EAT
  { at: '2026-11-25T23:59:00.000Z', nairobi: '2026-11-26', utc: '2026-11-25' }, // 02:59 EAT
  { at: '2026-11-26T00:00:00.000Z', nairobi: '2026-11-26', utc: '2026-11-26' }, // 03:00 EAT
] as const;

export const CASES = MOMENTS.flatMap((m) => [
  { at: m.at, timezone: 'Africa/Nairobi', today: m.nairobi as string },
  { at: m.at, timezone: 'UTC',            today: m.utc as string },
]);

/** The expected outcome, the same for every case: only `today` differs. */
export const EXPECTED = {
  selfCheckInDate:            'today',
  closeToday:                 422,
  closeYesterday:             200,
  labourYesterday:            409,
  labourToday:                201,
  attendanceYesterday:        409,
  attendanceToday:            201,
  selfCheckInAgain:           '201, one record',
  editYesterdayLabour:        409,
  // Dated `today`, queued offline and sent the next day.
  sentLateBeforeTheClose:     201,
  closeTheNextDay:            200,
  sentLateAfterTheClose:      409,
};

export type Outcome = { [K in keyof typeof EXPECTED]: string | number };

export function shiftDay(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Runs `fn` with the clock (Date only, not timers) set to `iso`. */
export async function atMoment<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const RealDate = globalThis.Date;
  const fixed = RealDate.parse(iso);
  class FixedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fixed);
      else super(...(args as [number]));
    }
    static now() { return fixed; }
    static [Symbol.hasInstance](v: unknown) { return Object.prototype.toString.call(v) === '[object Date]'; }
  }
  globalThis.Date = FixedDate as DateConstructor;
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}

let seq = 0;

export async function runMidnightCase(
  app: FastifyInstance,
  prisma: PrismaClient,
  c: { at: string; timezone: string; today: string },
): Promise<Outcome> {
  seq += 1;
  const tag = `midnight-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  const company = await prisma.company.create({ data: { name: tag, slug: tag, currency: 'KES', timezone: c.timezone } });
  const companyId = company.id;
  const person = (role: 'company_admin' | 'finance_officer' | 'worker') => prisma.user.create({
    data: { companyId, email: `${role}-${tag}@example.test`, passwordHash: 'x', firstName: role, lastName: 'Test', role },
  });
  const [admin, fo, workerUser] = [await person('company_admin'), await person('finance_officer'), await person('worker')];
  const project = await prisma.project.create({ data: { companyId, name: 'P', status: 'active' } });
  const site = await prisma.jobSite.create({ data: { companyId, projectId: project.id, name: 'S' } });
  const workers: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const w = await prisma.worker.create({
      data: { companyId, firstName: `W${i}`, lastName: 'T', dailyWage: 1500, currency: 'KES', userId: i === 0 ? workerUser.id : null },
    });
    await prisma.workerAssignment.create({
      data: { companyId, projectId: project.id, siteId: site.id, workerId: w.id, assignedById: admin.id },
    });
    workers.push(w.id);
  }

  const base = `/api/v1/projects/${project.id}/sites/${site.id}`;
  const call = (method: 'POST' | 'PATCH', url: string, u: typeof admin, payload: object) => {
    const token = app.jwt.sign({ sub: u.id, email: u.email, role: u.role, companyId, canViewFinance: false });
    return app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
  };
  const labour     = async (worker: number, date: string) =>
    (await call('POST', `${base}/labour`, admin, { workerId: workers[worker], date, hoursWorked: 8 })).statusCode;
  const attendance = async (worker: number, date: string) =>
    (await call('POST', `${base}/attendance`, admin, { workerId: workers[worker], date, status: 'present' })).statusCode;
  const close      = async (lockedThrough: string) =>
    (await call('POST', '/api/v1/pay-period-lock/close', fo, { lockedThrough })).statusCode;
  const checkIn    = () => call('POST', `${base}/attendance/self`, workerUser, { checkInTime: '07:30' });

  const { today } = c;
  const yesterday = shiftDay(today, -1);
  const old = await prisma.labourEntry.create({
    data: {
      companyId, projectId: project.id, siteId: site.id, workerId: workers[3]!, registeredById: admin.id,
      date: new Date(`${yesterday}T00:00:00.000Z`), hoursWorked: 8, dailyRate: 1500, currency: 'KES',
    },
  });

  const now = await atMoment(c.at, async () => {
    const first = await checkIn();
    const firstDate = first.statusCode === 201 ? first.json().record.date.slice(0, 10) : String(first.statusCode);
    const out = {
      selfCheckInDate:     firstDate === today ? 'today' : firstDate,
      closeToday:          await close(today),
      closeYesterday:      await close(yesterday),
      labourYesterday:     await labour(1, yesterday),
      labourToday:         await labour(1, today),
      attendanceYesterday: await attendance(1, yesterday),
      attendanceToday:     await attendance(1, today),
      editYesterdayLabour: (await call('PATCH', `${base}/labour/${old.id}`, admin, { hoursWorked: 4 })).statusCode,
    };
    const again = await checkIn();
    const records = await prisma.attendanceRecord.count({ where: { companyId, workerId: workers[0] } });
    return { ...out, selfCheckInAgain: `${again.statusCode}, ${records === 1 ? 'one record' : `${records} records`}` };
  });

  // Noon UTC on the following company day.
  const later = await atMoment(`${shiftDay(today, 1)}T12:00:00.000Z`, async () => ({
    sentLateBeforeTheClose: await labour(2, today),
    closeTheNextDay:        await close(today),
    sentLateAfterTheClose:  await labour(3, today),
  }));

  return { ...now, ...later };
}
