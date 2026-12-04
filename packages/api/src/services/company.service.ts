import { prisma } from '../utils/prisma';
import { NotFoundError, ValidationError } from '../utils/errors';
import { RequestUser } from '../types';
import { closeCompanyClients } from './event-emitter.service';

const MAX_SUSPENSION_REASON_LENGTH = 500;

export interface SetCompanyActiveResult {
  companyId: string;
  isActive:  boolean;
  /** false when the company was already in the requested state (nothing written). */
  changed:   boolean;
}

/**
 * Suspend (active = false) or reactivate (active = true) a company. For the
 * command-line operator tool only: no API route calls it, so no company user,
 * a company admin included, can suspend or reactivate a company.
 *
 * Nothing is deleted. While the company is suspended, every authenticated
 * request, token refresh, sign-in and password reset or setup link of its
 * users is refused with COMPANY_SUSPENDED (middleware/authenticate.ts,
 * auth.service.ts), its devices are sent no notifications (push.service.ts)
 * and its live-update streams are refused and closed (events.routes.ts).
 * Reactivating restores access with the same sessions and devices.
 *
 * The change and the reason are written to the audit log in the same
 * transaction. A call that does not change the state writes nothing.
 */
export async function setCompanyActive(
  companyId: string,
  active: boolean,
  reason: string,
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
        },
      },
    });
    return true;
  });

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
