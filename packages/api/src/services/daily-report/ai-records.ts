import { prisma } from '../../utils/prisma';
import type { CompanyRecords } from './extractor/pseudonymise';

const fullName = (first: string | null | undefined, last: string | null | undefined) =>
  `${first ?? ''} ${last ?? ''}`.trim();

/**
 * The names and identifiers the company holds, used to take them out of the
 * notes before AI drafting (extractor/pseudonymise.ts):
 *
 *  - workers: names, ID numbers, phone numbers, emergency contact names and phones
 *  - team members (users): names and phone numbers
 *  - contractors and suppliers: business names, contact people, phone numbers
 *  - deliveries: supplier and driver names as recorded
 *  - consultant cost entries of its budgets: consultant names
 *
 * Inactive records are included. Scoped to the company; read only; never sent
 * to the provider or returned to a client.
 */
export async function loadCompanyRecordsForAi(companyId: string): Promise<CompanyRecords> {
  const [workers, users, contractors, suppliers, deliveries, consultants] = await Promise.all([
    prisma.worker.findMany({
      where:  { companyId },
      select: { firstName: true, lastName: true, idNumber: true, phone: true, emergencyContactName: true, emergencyContactPhone: true },
    }),
    prisma.user.findMany({ where: { companyId }, select: { firstName: true, lastName: true, phone: true } }),
    prisma.contractor.findMany({ where: { companyId }, select: { name: true, contactPerson: true, phone: true } }),
    prisma.supplier.findMany({ where: { companyId }, select: { name: true, contactPerson: true, phone: true } }),
    prisma.deliveryRecord.findMany({
      where:    { companyId },
      select:   { supplierName: true, driverName: true },
      distinct: ['supplierName', 'driverName'],
    }),
    prisma.consultantCostEntry.findMany({
      where:    { companyId },
      select:   { consultantName: true },
      distinct: ['consultantName'],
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
