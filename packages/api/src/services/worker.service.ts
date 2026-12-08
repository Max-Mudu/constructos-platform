import { prisma } from '../utils/prisma';
import { AppError, NotFoundError, ValidationError } from '../utils/errors';
import { RequestUser } from '../types';
import { Prisma, WorkerEmploymentStatus } from '@prisma/client';
import { getAccessibleProjectIds, getAccessibleSiteIds } from '../middleware/requireProjectAccess';
import { FieldNotCollectedError, isNewText, sensitiveFieldsEnabled } from '../utils/sensitive-fields';
import { canViewFinancialData } from './report.service';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CreateWorkerInput {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  idNumber?: string;
  trade?: string;
  dailyWage?: number;
  currency?: string;
  employmentStatus?: WorkerEmploymentStatus;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  notes?: string;
}

export interface UpdateWorkerInput {
  firstName?: string;
  lastName?: string;
  email?: string | null;
  phone?: string | null;
  idNumber?: string | null;
  trade?: string | null;
  dailyWage?: number | null;
  currency?: string;
  employmentStatus?: WorkerEmploymentStatus;
  isActive?: boolean;
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  notes?: string | null;
}

export interface ListWorkersFilters {
  search?: string;
  trade?: string;
  isActive?: boolean;
  siteId?: string;
  projectId?: string;
}

// ─── Select ───────────────────────────────────────────────────────────────────

const WORKER_SELECT = {
  id: true,
  companyId: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  idNumber: true,
  trade: true,
  dailyWage: true,
  currency: true,
  employmentStatus: true,
  isActive: true,
  emergencyContactName: true,
  emergencyContactPhone: true,
  notes: true,
  photoUrl: true,
  createdAt: true,
  updatedAt: true,
} as const;

// ─── Financial field visibility ───────────────────────────────────────────────
//
// dailyWage and currency are FINANCIAL (an individual pay rate). They are
// returned only to callers passing canViewFinancialData(actor):
//   - super_admin / company_admin / finance_officer: every worker in the company;
//   - project_manager with canViewFinance: only workers with an active
//     assignment on a project the PM is an active member of (a worker is a
//     company-level record, so "member projects only" is decided per worker).
// Everyone else gets the record with those two keys OMITTED (never 0/null).
// Audit-log snapshots keep the full record.
//
// WRITING dailyWage / currency follows the same rule (assertMayWriteWage):
//   - company_admin / finance_officer / super_admin: any worker in the company;
//   - project_manager with canViewFinance: only a worker with an active
//     assignment on a project the PM is an active member of — so never on
//     create, where the worker has no project yet;
//   - everyone else: never.
// A create/update that INCLUDES either key without that authorisation is
// rejected with 403 FINANCE_ACCESS_DENIED; writes omitting both keys are
// unaffected.

type WorkerFinancialKey = 'dailyWage' | 'currency';

/** Strips the financial keys from a worker record (any select that includes them). */
function withoutWage<T extends Record<WorkerFinancialKey, unknown>>(
  worker: T,
): Omit<T, WorkerFinancialKey> {
  const { dailyWage: _dailyWage, currency: _currency, ...rest } = worker;
  return rest;
}

/**
 * Returns the subset of workerIds whose wage the actor may see.
 * Never inferred from membership alone: the finance gate is checked first.
 */
async function wageVisibleWorkerIds(
  actor: RequestUser,
  workerIds: string[],
): Promise<Set<string>> {
  if (workerIds.length === 0 || !canViewFinancialData(actor)) return new Set();

  const projectIds = await getAccessibleProjectIds(actor.companyId, actor.id, actor.role);
  if (projectIds === null) return new Set(workerIds); // company-wide finance roles

  if (projectIds.length === 0) return new Set();
  const assignments = await prisma.workerAssignment.findMany({
    where: {
      companyId: actor.companyId,
      workerId:  { in: workerIds },
      projectId: { in: projectIds },
      removedAt: null,
    },
    select: { workerId: true },
  });
  return new Set(assignments.map((a) => a.workerId));
}

type WorkerRecord = Prisma.WorkerGetPayload<{ select: typeof WORKER_SELECT }>;

/** A worker as returned to the caller; dailyWage/currency absent without finance access. */
export type WorkerView<T extends WorkerRecord = WorkerRecord> =
  Omit<T, WorkerFinancialKey> & Partial<Pick<T, WorkerFinancialKey>>;

async function presentWorkers<T extends WorkerRecord>(
  workers: T[],
  actor: RequestUser,
): Promise<WorkerView<T>[]> {
  const visible = await wageVisibleWorkerIds(actor, workers.map((w) => w.id));
  return workers.map((w) => (visible.has(w.id) ? w : withoutWage(w)) as WorkerView<T>);
}

async function presentWorker<T extends WorkerRecord>(
  worker: T,
  actor: RequestUser,
): Promise<WorkerView<T>> {
  const [view] = await presentWorkers([worker], actor);
  return view!;
}

function includesWageFields(input: { dailyWage?: unknown; currency?: unknown }): boolean {
  return input.dailyWage !== undefined || input.currency !== undefined;
}

/**
 * Throws 403 FINANCE_ACCESS_DENIED unless the actor may write wage fields of
 * `workerId` (an existing worker) or of a worker being created (`null`).
 */
async function assertMayWriteWage(actor: RequestUser, workerId: string | null): Promise<void> {
  const deny = () => new AppError(403, 'Finance access denied: you cannot set or change worker pay rates', 'FINANCE_ACCESS_DENIED');
  if (!canViewFinancialData(actor)) throw deny();

  if (workerId === null) {
    // No project exists for a new worker, so only company-wide finance roles qualify.
    const projectIds = await getAccessibleProjectIds(actor.companyId, actor.id, actor.role);
    if (projectIds !== null) throw deny();
    return;
  }
  const allowed = await wageVisibleWorkerIds(actor, [workerId]);
  if (!allowed.has(workerId)) throw deny();
}

// ─── Visibility scope (PII) ───────────────────────────────────────────────────
//
// Which workers a caller may see or edit at all:
//   - company-wide roles (super_admin / company_admin / finance_officer): all
//     workers in the company;
//   - site_supervisor: workers actively assigned to a site the supervisor is
//     explicitly (siteId) assigned to;
//   - any other role (project_manager): workers actively assigned to a project
//     the caller is an active member of.
// Used by listWorkers, getWorker, updateWorker and deactivateWorker (list and
// get also add creator visibility, below). List filters (?projectId= /
// ?siteId=) are ANDed with it, so they can only narrow.

/**
 * Returns all site IDs a supervisor is explicitly assigned to across ALL projects.
 */
async function getSupervisorAllSiteIds(userId: string): Promise<string[]> {
  const memberships = await prisma.projectMember.findMany({
    where: { userId, removedAt: null, siteId: { not: null } },
    select: { siteId: true },
  });
  return memberships.map((m) => m.siteId as string);
}

/** Prisma condition restricting workers to the actor's scope; `{}` when company-wide. */
async function workerScopeWhere(actor: RequestUser): Promise<Prisma.WorkerWhereInput> {
  if (actor.role === 'site_supervisor') {
    const siteIds = await getSupervisorAllSiteIds(actor.id);
    return { assignments: { some: { siteId: { in: siteIds }, removedAt: null } } };
  }
  const projectIds = await getAccessibleProjectIds(actor.companyId, actor.id, actor.role);
  if (projectIds === null) return {};
  return { assignments: { some: { projectId: { in: projectIds }, removedAt: null } } };
}

// ─── Creator visibility (read only) ───────────────────────────────────────────
//
// A project_manager or site_supervisor may also SEE (list / get — never update,
// deactivate, assign or see wages of) a worker they registered while it awaits
// assignment. Visible only when ALL hold:
//   1. same company (actor.companyId from the JWT) and createdById = actor.id;
//   2. the worker has NO active assignment anywhere — once assigned, the normal
//      assignment-based scope above decides, so a worker placed on a project or
//      site the creator is not on drops out of the creator's view;
//   3. the actor still holds an authorised context in the company: an active
//      project membership (PM) or an active site membership (supervisor) on a
//      project of actor.companyId. Losing all of it hides these workers too.
// Rows created before createdById was recorded are NULL and never match.

const CREATOR_VISIBLE_ROLES = new Set<string>(['project_manager', 'site_supervisor']);

async function creatorVisibleWhere(actor: RequestUser): Promise<Prisma.WorkerWhereInput | null> {
  if (!CREATOR_VISIBLE_ROLES.has(actor.role)) return null;
  const context = await prisma.projectMember.findFirst({
    where: {
      userId:    actor.id,
      removedAt: null,
      project:   { companyId: actor.companyId },
      ...(actor.role === 'site_supervisor' && { siteId: { not: null } }),
    },
    select: { id: true },
  });
  if (!context) return null;
  return { createdById: actor.id, assignments: { none: { removedAt: null } } };
}

/** Read scope (list / get): role scope, widened only by creator visibility. */
export async function workerReadScopeWhere(actor: RequestUser): Promise<Prisma.WorkerWhereInput> {
  const scope = await workerScopeWhere(actor);
  const created = await creatorVisibleWhere(actor);
  return created ? { OR: [scope, created] } : scope;
}

// ─── Service functions ────────────────────────────────────────────────────────

export async function listWorkers(actor: RequestUser, filters: ListWorkersFilters = {}) {
  // Role scope; the query filters below are ANDed with it (they used to share
  // the `assignments` key and overwrite it, widening a PM/supervisor's scope).
  const scopeFilter = await workerReadScopeWhere(actor);

  // Build search / filter conditions
  const searchFilter = filters.search
    ? {
        OR: [
          { firstName: { contains: filters.search, mode: 'insensitive' as const } },
          { lastName:  { contains: filters.search, mode: 'insensitive' as const } },
          { idNumber:  { contains: filters.search, mode: 'insensitive' as const } },
          { phone:     { contains: filters.search, mode: 'insensitive' as const } },
        ],
      }
    : {};

  const tradeFilter  = filters.trade    ? { trade: filters.trade }        : {};
  const activeFilter = filters.isActive !== undefined ? { isActive: filters.isActive } : {};
  const siteFilter   = filters.siteId
    ? { assignments: { some: { siteId: filters.siteId, removedAt: null } } }
    : {};
  const projectFilter = filters.projectId
    ? { assignments: { some: { projectId: filters.projectId, removedAt: null } } }
    : {};

  const workers = await prisma.worker.findMany({
    where: {
      companyId: actor.companyId,
      AND: [scopeFilter, searchFilter, tradeFilter, activeFilter, siteFilter, projectFilter],
    },
    select:  WORKER_SELECT,
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
    take:    500,
  });
  return presentWorkers(workers, actor);
}

export async function getWorker(workerId: string, actor: RequestUser) {
  const worker = await prisma.worker.findFirst({
    where: { id: workerId, companyId: actor.companyId, AND: [await workerReadScopeWhere(actor)] },
    select: {
      ...WORKER_SELECT,
      assignments: {
        where: { removedAt: null },
        select: {
          id: true,
          projectId: true,
          siteId: true,
          assignedAt: true,
          project: { select: { id: true, name: true } },
          site: { select: { id: true, name: true } },
        },
      },
    },
  });
  if (!worker) throw new NotFoundError('Worker');
  return presentWorker(worker, actor);
}

// ─── Emergency contact (data-minimisation setting) ───────────────────────────
//
// While SENSITIVE_DATA_FIELDS is disabled (utils/sensitive-fields.ts), a new
// emergency contact name or phone is refused with 400 FIELD_NOT_COLLECTED. An
// empty value, null (clearing) and the value already stored are accepted.

const EMERGENCY_CONTACT_FIELDS = ['emergencyContactName', 'emergencyContactPhone'] as const;
type EmergencyContact = Pick<UpdateWorkerInput, (typeof EMERGENCY_CONTACT_FIELDS)[number]>;

function assertNoNewEmergencyContact(input: EmergencyContact, stored?: EmergencyContact): void {
  if (sensitiveFieldsEnabled()) return;
  for (const field of EMERGENCY_CONTACT_FIELDS) {
    if (isNewText(input[field], stored?.[field])) throw new FieldNotCollectedError(field);
  }
}

export async function createWorker(input: CreateWorkerInput, actor: RequestUser) {
  if (includesWageFields(input)) await assertMayWriteWage(actor, null);
  assertNoNewEmergencyContact(input);

  const worker = await prisma.worker.create({
    data: {
      companyId:            actor.companyId,
      createdById:          actor.id,
      firstName:            input.firstName,
      lastName:             input.lastName,
      email:                input.email,
      phone:                input.phone,
      idNumber:             input.idNumber,
      trade:                input.trade,
      dailyWage:            input.dailyWage,
      currency:             input.currency ?? 'USD',
      employmentStatus:     input.employmentStatus ?? 'active',
      emergencyContactName: input.emergencyContactName,
      emergencyContactPhone: input.emergencyContactPhone,
      notes:                input.notes,
    },
    select: WORKER_SELECT,
  });

  await prisma.auditLog.create({
    data: {
      companyId:   actor.companyId,
      userId:      actor.id,
      userEmail:   actor.email,
      userRole:    actor.role,
      action:      'create',
      entityType:  'worker',
      entityId:    worker.id,
      changesAfter: worker as object,
    },
  });

  return presentWorker(worker, actor);
}

// ─── Reactivation ─────────────────────────────────────────────────────────────
//
// A worker is active when isActive is true AND the employment status is
// 'active'. Making a worker who is not active active again (PATCH
// employmentStatus 'active') is reserved to the company admin; anyone else
// gets 403 WORKER_REACTIVATION_DENIED. Every other change, including
// suspending or deactivating a worker in scope, follows the rules above.
// The status is checked with the worker row locked (FOR UPDATE) in the same
// transaction as the change, so it cannot be overtaken by a concurrent
// deactivation.

const REACTIVATION_ROLES = new Set<string>(['company_admin']);

export class WorkerReactivationDeniedError extends AppError {
  constructor() {
    super(403, 'Only a company admin can reactivate a worker', 'WORKER_REACTIVATION_DENIED');
  }
}

function isActiveWorker(w: { isActive: boolean; employmentStatus: WorkerEmploymentStatus }): boolean {
  return w.isActive && w.employmentStatus === 'active';
}

/** True when applying `input` makes a worker who is not active active. */
function reactivates(before: WorkerRecord, input: UpdateWorkerInput): boolean {
  if (isActiveWorker(before)) return false;
  const status = input.employmentStatus ?? before.employmentStatus;
  const isActive = input.isActive
    ?? (input.employmentStatus !== undefined ? input.employmentStatus === 'active' : before.isActive);
  return isActiveWorker({ isActive, employmentStatus: status });
}

export async function updateWorker(
  workerId: string,
  input: UpdateWorkerInput,
  actor: RequestUser,
) {
  const scope = await workerScopeWhere(actor);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id" FROM "workers"
      WHERE "id" = ${workerId} AND "companyId" = ${actor.companyId}
      FOR UPDATE`;
    const before = await tx.worker.findFirst({
      where: { id: workerId, companyId: actor.companyId, AND: [scope] },
      select: WORKER_SELECT,
    });
    if (!before) throw new NotFoundError('Worker');
    if (includesWageFields(input)) await assertMayWriteWage(actor, workerId);
    if (reactivates(before, input) && !REACTIVATION_ROLES.has(actor.role)) {
      throw new WorkerReactivationDeniedError();
    }
    assertNoNewEmergencyContact(input, before);

    const after = await tx.worker.update({
      where: { id: workerId },
      data: {
        ...(input.firstName            !== undefined && { firstName: input.firstName }),
        ...(input.lastName             !== undefined && { lastName: input.lastName }),
        ...(input.email                !== undefined && { email: input.email }),
        ...(input.phone                !== undefined && { phone: input.phone }),
        ...(input.idNumber             !== undefined && { idNumber: input.idNumber }),
        ...(input.trade                !== undefined && { trade: input.trade }),
        ...(input.dailyWage            !== undefined && { dailyWage: input.dailyWage }),
        ...(input.currency             !== undefined && { currency: input.currency }),
        ...(input.employmentStatus     !== undefined && {
          employmentStatus: input.employmentStatus,
          isActive: input.employmentStatus === 'active',
        }),
        ...(input.isActive             !== undefined && { isActive: input.isActive }),
        ...(input.emergencyContactName !== undefined && { emergencyContactName: input.emergencyContactName }),
        ...(input.emergencyContactPhone !== undefined && { emergencyContactPhone: input.emergencyContactPhone }),
        ...(input.notes                !== undefined && { notes: input.notes }),
      },
      select: WORKER_SELECT,
    });

    await tx.auditLog.create({
      data: {
        companyId:    actor.companyId,
        userId:       actor.id,
        userEmail:    actor.email,
        userRole:     actor.role,
        action:       'update',
        entityType:   'worker',
        entityId:     workerId,
        changesBefore: before as object,
        changesAfter:  after as object,
      },
    });

    return after;
  });

  return presentWorker(updated, actor);
}

export async function deactivateWorker(workerId: string, actor: RequestUser) {
  const worker = await prisma.worker.findFirst({
    where: { id: workerId, companyId: actor.companyId, AND: [await workerScopeWhere(actor)] },
    select: WORKER_SELECT,
  });
  if (!worker) throw new NotFoundError('Worker');

  const updated = await prisma.worker.update({
    where: { id: workerId },
    data: { isActive: false, employmentStatus: 'inactive' },
    select: WORKER_SELECT,
  });

  await prisma.auditLog.create({
    data: {
      companyId:    actor.companyId,
      userId:       actor.id,
      userEmail:    actor.email,
      userRole:     actor.role,
      action:       'delete',
      entityType:   'worker',
      entityId:     workerId,
      changesBefore: worker as object,
      changesAfter:  updated as object,
    },
  });
}

// ─── Worker assignments ───────────────────────────────────────────────────────

export async function listSiteWorkers(
  projectId: string,
  siteId: string,
  actor: RequestUser,
) {
  // Same site rule as the other site routes: a site-scoped role sees only
  // the sites its membership names (generic 404 otherwise).
  const accessibleSiteIds = await getAccessibleSiteIds(projectId, actor.id, actor.role);
  if (accessibleSiteIds !== null && !accessibleSiteIds.includes(siteId)) {
    throw new NotFoundError('Site');
  }

  const workers = await prisma.worker.findMany({
    where: {
      companyId: actor.companyId,
      assignments: {
        some: { projectId, siteId, removedAt: null },
      },
    },
    select: WORKER_SELECT,
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
  });
  return presentWorkers(workers, actor);
}

export async function assignWorkerToSite(
  projectId: string,
  siteId: string,
  workerId: string,
  actor: RequestUser,
) {
  // Verify worker belongs to this company
  const worker = await prisma.worker.findFirst({
    where: { id: workerId, companyId: actor.companyId },
    select: { id: true },
  });
  if (!worker) throw new NotFoundError('Worker');

  // Verify site belongs to this company + project
  const site = await prisma.jobSite.findFirst({
    where: { id: siteId, projectId, companyId: actor.companyId },
    select: { id: true },
  });
  if (!site) throw new NotFoundError('Site');

  // Upsert: restore if previously removed
  const existing = await prisma.workerAssignment.findUnique({
    where: { siteId_workerId: { siteId, workerId } },
  });

  if (existing) {
    if (existing.removedAt === null) {
      throw new ValidationError('Worker is already assigned to this site');
    }
    // Restore
    const assignment = await prisma.workerAssignment.update({
      where: { id: existing.id },
      data: {
        removedAt:   null,
        assignedById: actor.id,
        assignedAt:   new Date(),
        projectId,
      },
    });
    await prisma.auditLog.create({
      data: {
        companyId:   actor.companyId,
        userId:      actor.id,
        userEmail:   actor.email,
        userRole:    actor.role,
        action:      'create',
        entityType:  'worker_assignment',
        entityId:    assignment.id,
        changesAfter: { workerId, siteId, projectId } as object,
      },
    });
    return assignment;
  }

  const assignment = await prisma.workerAssignment.create({
    data: {
      companyId:   actor.companyId,
      projectId,
      siteId,
      workerId,
      assignedById: actor.id,
    },
  });

  await prisma.auditLog.create({
    data: {
      companyId:   actor.companyId,
      userId:      actor.id,
      userEmail:   actor.email,
      userRole:    actor.role,
      action:      'create',
      entityType:  'worker_assignment',
      entityId:    assignment.id,
      changesAfter: { workerId, siteId, projectId } as object,
    },
  });

  return assignment;
}

export async function removeWorkerFromSite(
  projectId: string,
  siteId: string,
  workerId: string,
  actor: RequestUser,
) {
  const assignment = await prisma.workerAssignment.findFirst({
    where: { siteId, workerId, projectId, companyId: actor.companyId, removedAt: null },
  });
  if (!assignment) throw new NotFoundError('Worker assignment');

  await prisma.workerAssignment.update({
    where: { id: assignment.id },
    data: { removedAt: new Date() },
  });

  await prisma.auditLog.create({
    data: {
      companyId:    actor.companyId,
      userId:       actor.id,
      userEmail:    actor.email,
      userRole:     actor.role,
      action:       'delete',
      entityType:   'worker_assignment',
      entityId:     assignment.id,
      changesBefore: { workerId, siteId, projectId } as object,
    },
  });
}
