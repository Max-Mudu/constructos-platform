import { Prisma } from '@prisma/client';
import { prisma } from '../../utils/prisma';
import { RequestUser } from '../../types';
import { getAccessibleProjectIds, getAccessibleSiteIds } from '../../middleware/requireProjectAccess';
import { workerReadScopeWhere } from '../worker.service';
import { listContractors } from '../contractor.service';
import { listSuppliers } from '../supplier.service';
import { financeProjectFilter, getFinanceReadScope } from '../budget.service';
import { DAILY_REPORT_EDIT_ROLES } from './policy';
import { NO_RECORDS, type CompanyRecords } from './extractor/pseudonymise';

const fullName = (first: string | null | undefined, last: string | null | undefined) =>
  `${first ?? ''} ${last ?? ''}`.trim();

/**
 * The names and identifiers used to take them out of the notes before AI
 * drafting (extractor/pseudonymise.ts): only records this user may read
 * through the app, scoped by the same rules as those reads, so the text to
 * send shows nothing about records the user cannot see.
 *
 *  - workers the user may see (worker.service.ts workerReadScopeWhere): names,
 *    ID numbers, phone numbers, emergency contact names and phones
 *  - team members: the user; a project manager also the members of their
 *    projects (names only); a company admin everyone in the company
 *  - contractors and suppliers: business names, contact people, phone numbers
 *    (the company lists every daily-report editor may read)
 *  - deliveries on the projects and sites the user may open: supplier and
 *    driver names
 *  - consultant cost entries, only with financial read access, on projects in
 *    that access (budget.service.ts getFinanceReadScope): consultant names
 *
 * Inactive records are included. Read only; never sent to the provider or
 * returned to a client. Roles that may not edit daily reports get nothing.
 */
export async function loadRecordsForAi(actor: RequestUser): Promise<CompanyRecords> {
  if (!DAILY_REPORT_EDIT_ROLES.includes(actor.role)) return NO_RECORDS;
  const companyId = actor.companyId;

  const [workers, users, contractors, suppliers, deliveries, consultants] = await Promise.all([
    workerReadScopeWhere(actor).then((scope) => prisma.worker.findMany({
      where:  { companyId, AND: [scope] },
      select: { firstName: true, lastName: true, idNumber: true, phone: true, emergencyContactName: true, emergencyContactPhone: true },
    })),
    teamMembers(actor),
    listContractors(actor),
    listSuppliers(actor, true),
    deliveryScopeWhere(actor).then((scope) => scope === null ? [] : prisma.deliveryRecord.findMany({
      where:    { companyId, AND: [scope] },
      select:   { supplierName: true, driverName: true },
      distinct: ['supplierName', 'driverName'],
    })),
    getFinanceReadScope(actor).then((scope) => {
      if (scope === null) return [];
      const projectId = financeProjectFilter(scope);
      return prisma.consultantCostEntry.findMany({
        where:    { companyId, ...(projectId !== undefined && { projectId }) },
        select:   { consultantName: true },
        distinct: ['consultantName'],
      });
    }),
  ]);

  return {
    workers: workers.map((w) => fullName(w.firstName, w.lastName)),
    people: [
      ...users.map((u) => fullName(u.firstName, u.lastName)),
      ...workers.map((w) => w.emergencyContactName),
      ...contractors.map((c) => c.contactPerson),
      ...suppliers.map((s) => s.contactPerson),
      ...deliveries.map((d) => d.driverName),
      ...consultants.map((c) => c.consultantName),
    ],
    contractors: contractors.map((c) => c.name),
    suppliers:   [...suppliers.map((s) => s.name), ...deliveries.map((d) => d.supplierName)],
    idNumbers:   workers.map((w) => w.idNumber),
    phones: [
      ...workers.flatMap((w) => [w.phone, w.emergencyContactPhone]),
      ...users.map((u) => u.phone),
      ...contractors.map((c) => c.phone),
      ...suppliers.map((s) => s.phone),
    ],
  };
}

/**
 * Team members whose names the user may read: a company admin, every user of
 * the company (GET /companies/me/users); a project manager, the members of
 * their projects (GET /projects/:projectId/members, names only); anyone, their
 * own name and phone number.
 */
async function teamMembers(actor: RequestUser): Promise<Array<{ firstName: string; lastName: string; phone: string | null }>> {
  const self = await prisma.user.findFirst({
    where:  { id: actor.id, companyId: actor.companyId },
    select: { firstName: true, lastName: true, phone: true },
  });
  const own = self ? [self] : [];
  if (actor.role === 'company_admin') {
    const all = await prisma.user.findMany({
      where:  { companyId: actor.companyId, role: { not: 'super_admin' } },
      select: { firstName: true, lastName: true, phone: true },
    });
    return [...own, ...all];
  }
  if (actor.role === 'project_manager') {
    const projectIds = await getAccessibleProjectIds(actor.companyId, actor.id, actor.role);
    const members = await prisma.projectMember.findMany({
      where: {
        removedAt: null,
        project:   { companyId: actor.companyId },
        ...(projectIds !== null && { projectId: { in: projectIds } }),
      },
      select: { user: { select: { firstName: true, lastName: true } } },
    });
    return [...own, ...members.map((m) => ({ ...m.user, phone: null }))];
  }
  return own;
}

/**
 * Deliveries the user may read (delivery.service.ts): every delivery of the
 * company for company-wide roles; otherwise those on the user's projects,
 * limited to their sites where their membership names sites. null: none.
 */
async function deliveryScopeWhere(actor: RequestUser): Promise<Prisma.DeliveryRecordWhereInput | null> {
  const projectIds = await getAccessibleProjectIds(actor.companyId, actor.id, actor.role);
  if (projectIds === null) return {};
  if (projectIds.length === 0) return null;
  const perProject = await Promise.all(projectIds.map(async (projectId): Promise<Prisma.DeliveryRecordWhereInput> => {
    const siteIds = await getAccessibleSiteIds(projectId, actor.id, actor.role);
    return siteIds === null ? { projectId } : { projectId, siteId: { in: siteIds } };
  }));
  return { OR: perProject };
}
