import { prisma } from '../utils/prisma';
import { NotFoundError } from '../utils/errors';
import { RequestUser } from '../types';

export interface UpdateCompanyInput {
  name?: string;
  country?: string;
  currency?: string;
  timezone?: string;
}

// ─── Suspension ──────────────────────────────────────────────────────────────
//
// INTERFACE STUB: setCompanyActive is owned by the company-suspension change,
// which makes a suspension enforceable (sessions, API, push, live updates).
// Until that change replaces this body, it only records the flag and the audit
// row; COMPANY_SUSPENSION_ENFORCED tells callers so.

export const COMPANY_SUSPENSION_ENFORCED = false;

export interface SetCompanyActiveInput {
  isActive: boolean;
  reason:   string;
  /** Who did it: an operator name, or a signed-in user. */
  actor:    { operator: string } | { user: RequestUser };
  /** Where it came from, for the audit row (e.g. "company-admin"). */
  source:   string;
}

/** Suspends (isActive false) or reactivates a company. Returns whether anything changed. */
export async function setCompanyActive(companyId: string, input: SetCompanyActiveInput): Promise<{ changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: companyId }, select: { isActive: true } });
    if (!company) throw new NotFoundError('Company');
    if (company.isActive === input.isActive) return { changed: false };
    await tx.company.update({ where: { id: companyId }, data: { isActive: input.isActive } });
    const user = 'user' in input.actor ? input.actor.user : null;
    await tx.auditLog.create({
      data: {
        companyId,
        userId:        user?.id,
        userEmail:     user?.email,
        userRole:      user?.role,
        action:        'update',
        entityType:    'company',
        entityId:      companyId,
        changesBefore: { isActive: company.isActive },
        changesAfter:  {
          event:    input.isActive ? 'company_reactivated' : 'company_suspended',
          isActive: input.isActive,
          reason:   input.reason,
          source:   input.source,
          ...('operator' in input.actor && { operator: input.actor.operator }),
        },
      },
    });
    return { changed: true };
  });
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
