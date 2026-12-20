import { prisma } from '../utils/prisma';
import { AppError, NotFoundError, ForbiddenError, ConflictError, ValidationError } from '../utils/errors';
import { RequestUser } from '../types';
import { InvoiceStatus, InvoiceVendorType, Prisma } from '@prisma/client';
import { createNotification } from './notification.service';
import { emitToCompany } from './event-emitter.service';
import { requireFinanceReadScope, financeProjectFilter, isProjectInFinanceScope } from './budget.service';
import { invoiceTotalsByCurrency, totalsForCurrency } from '../utils/invoice-balance';
import { toCents } from '../utils/labour-cost';

// ─── RBAC helpers ─────────────────────────────────────────────────────────────

const MANAGE_ROLES = ['company_admin', 'finance_officer', 'project_manager'] as const;

function canManage(actor: RequestUser): boolean {
  return (MANAGE_ROLES as readonly string[]).includes(actor.role);
}

function canFinanceApprove(actor: RequestUser): boolean {
  return actor.role === 'company_admin' || actor.role === 'finance_officer';
}

async function audit(
  actor: RequestUser,
  action: 'create' | 'update' | 'delete',
  entityType: string,
  entityId: string,
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      companyId: actor.companyId,
      userId:    actor.id,
      userEmail: actor.email,
      userRole:  actor.role,
      action,
      entityType,
      entityId,
    },
  });
}

// ─── Input Types ──────────────────────────────────────────────────────────────

export interface CreateInvoiceInput {
  projectId:             string;
  siteId?:               string;
  invoiceNumber:         string;
  vendorType:            InvoiceVendorType;
  contractorId?:         string;
  supplierId?:           string;
  consultantUserId?:     string;
  vendorName:            string;
  budgetLineItemId?:     string;
  variationOrderId?:     string;
  deliveryRecordId?:     string;
  labourEntryId?:        string;
  marketingBudgetEntryId?: string;
  consultantCostEntryId?: string;
  subtotal:              number;
  taxAmount?:            number;
  totalAmount:           number;
  currency?:             string;
  issueDate:             string;  // ISO date
  dueDate:               string;  // ISO date
  notes?:                string;
  lineItems?:            CreateLineItemInput[];
}

export interface UpdateInvoiceInput {
  invoiceNumber?:        string;
  vendorName?:           string;
  siteId?:               string | null;
  contractorId?:         string | null;
  supplierId?:           string | null;
  consultantUserId?:     string | null;
  budgetLineItemId?:     string | null;
  variationOrderId?:     string | null;
  deliveryRecordId?:     string | null;
  labourEntryId?:        string | null;
  marketingBudgetEntryId?: string | null;
  consultantCostEntryId?: string | null;
  subtotal?:             number;
  taxAmount?:            number;
  totalAmount?:          number;
  currency?:             string;
  issueDate?:            string;
  dueDate?:              string;
  notes?:                string | null;
}

export interface CreateLineItemInput {
  description: string;
  quantity:    number;
  unitRate:    number;
  amount:      number;
  notes?:      string;
}

export interface RecordPaymentInput {
  amount:      number;
  paymentDate: string;  // ISO date
  method:      string;
  reference?:  string;
  notes?:      string;
}

// ─── Include shapes ────────────────────────────────────────────────────────────

const INVOICE_INCLUDE = {
  project:              { select: { id: true, name: true, code: true } },
  site:                 { select: { id: true, name: true } },
  contractor:           { select: { id: true, name: true, tradeSpecialization: true } },
  supplier:             { select: { id: true, name: true, contactPerson: true } },
  consultantUser:       { select: { id: true, firstName: true, lastName: true, consultantType: true } },
  createdBy:            { select: { id: true, firstName: true, lastName: true } },
  approvedBy:           { select: { id: true, firstName: true, lastName: true } },
  budgetLineItem:       { select: { id: true, category: true, description: true } },
  variationOrder:       { select: { id: true, referenceNumber: true, description: true, amount: true } },
  deliveryRecord:       { select: { id: true, deliveryNoteNumber: true, itemDescription: true, deliveryDate: true } },
  labourEntry:          { select: { id: true, date: true, hoursWorked: true, currency: true, worker: { select: { id: true, firstName: true, lastName: true } } } },
  marketingBudgetEntry: { select: { id: true, campaignName: true, channel: true, vendorAgency: true } },
  consultantCostEntry:  { select: { id: true, consultantName: true, consultantType: true, feeAgreed: true } },
  lineItems:            true,
  payments: {
    include: {
      recordedBy: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
} as const;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Loads an invoice within the actor's financial scope. Used by every read AND
 * write path so a user can never act on an invoice they cannot read:
 *  - no financial scope (PM without canViewFinance, contractor, consultant,
 *    site_supervisor, viewer, worker) → 403
 *  - outside scope (other tenant, or PM non-member project) → 404
 */
async function getInvoiceOrThrow(invoiceId: string, actor: RequestUser) {
  const scope = await requireFinanceReadScope(actor);

  const where: Record<string, unknown> = { id: invoiceId, companyId: actor.companyId };
  const projectFilter = financeProjectFilter(scope);
  if (projectFilter !== undefined) where.projectId = projectFilter;

  const invoice = await prisma.invoice.findFirst({ where, include: INVOICE_INCLUDE });
  if (!invoice) throw new NotFoundError('Invoice not found');
  return invoice;
}

// ─── Status changes, one at a time ────────────────────────────────────────────
//
// Every change that depends on the invoice's status locks the invoice row,
// reads the status again and writes in the same transaction. Two people acting
// on one invoice at once are applied one after the other: when the first
// change makes the second one impossible (an approval after a cancellation, an
// edit after an approval), the second gets 409 and nothing is written.

const ALL_STATUSES: readonly InvoiceStatus[] = ['draft', 'submitted', 'approved', 'partially_paid', 'paid', 'overdue', 'disputed', 'cancelled'];
const except = (...s: InvoiceStatus[]) => ALL_STATUSES.filter((x) => !s.includes(x));

async function lockInvoiceStatus(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  companyId: string,
  allowed: readonly InvoiceStatus[],
): Promise<{ status: InvoiceStatus; updatedAt: Date }> {
  const rows = await tx.$queryRaw<Array<{ status: InvoiceStatus; updatedAt: Date }>>`
    SELECT "status", "updatedAt" FROM "invoices"
    WHERE "id" = ${invoiceId} AND "companyId" = ${companyId}
    FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundError('Invoice not found');
  const status = rows[0]!.status;
  if (!allowed.includes(status)) {
    throw new ConflictError(
      `This invoice was changed by someone else at the same time and is now ${status.replace('_', ' ')}. Reload it and try again.`,
    );
  }
  return rows[0]!;
}

// ─── Approval of the version the approver saw ────────────────────────────────
//
// An approval names the invoice version the approver reviewed: its updatedAt as
// returned by GET /invoices/:id. Every change to the invoice row moves it (edit
// of amount, currency, vendor, dates, links or notes; a status change), and
// adding or removing a line item moves it too. If the invoice changed after the
// approver opened it, or no version is sent (an older app), the approval is
// refused with 409 and nothing is written.

const VERSION_REQUIRED = 'This screen is out of date. Reload the invoice, review it and approve again.';
const VERSION_CHANGED  = 'This invoice changed since you opened it. Review the updated invoice before approving.';

/** Moves the invoice version when its line items change. */
async function touchInvoice(tx: Prisma.TransactionClient, invoiceId: string): Promise<void> {
  await tx.invoice.update({ where: { id: invoiceId }, data: { updatedAt: new Date() } });
}

// ─── Link-ID validation (never trust a supplied ID) ──────────────────────────

type InvoiceLinkInput = Pick<
  UpdateInvoiceInput,
  | 'siteId' | 'contractorId' | 'supplierId' | 'consultantUserId'
  | 'budgetLineItemId' | 'variationOrderId' | 'deliveryRecordId' | 'labourEntryId'
  | 'marketingBudgetEntryId' | 'consultantCostEntryId'
>;

/**
 * Validates every supplied link ID before anything is written.
 *  - contractorId, supplierId, consultantUserId: same company.
 *  - siteId and the project-scoped records (budget line item, variation,
 *    delivery, labour entry, marketing entry, consultant cost entry): same
 *    company AND the invoice's project (each model carries projectId directly).
 * Omitted (undefined) and explicit null (unlink) values are skipped. Any other
 * value that does not resolve throws the generic NotFoundError for that
 * entity, so a foreign ID and a nonexistent ID are indistinguishable.
 */
async function assertInvoiceLinksInScope(
  input: InvoiceLinkInput,
  companyId: string,
  projectId: string,
): Promise<void> {
  const inCompany = { companyId };
  const inProject = { companyId, projectId };
  const select    = { id: true } as const;

  const checks: Array<[unknown, string, (id: string) => Promise<unknown>]> = [
    [input.contractorId,           'Contractor',             (id) => prisma.contractor.findFirst({ where: { id, ...inCompany }, select })],
    [input.supplierId,             'Supplier',               (id) => prisma.supplier.findFirst({ where: { id, ...inCompany }, select })],
    [input.consultantUserId,       'User',                   (id) => prisma.user.findFirst({ where: { id, ...inCompany }, select })],
    [input.siteId,                 'Site',                   (id) => prisma.jobSite.findFirst({ where: { id, ...inProject }, select })],
    [input.budgetLineItemId,       'Budget line item',       (id) => prisma.budgetLineItem.findFirst({ where: { id, ...inProject }, select })],
    [input.variationOrderId,       'Variation order',        (id) => prisma.variationOrder.findFirst({ where: { id, ...inProject }, select })],
    [input.deliveryRecordId,       'Delivery record',        (id) => prisma.deliveryRecord.findFirst({ where: { id, ...inProject }, select })],
    [input.labourEntryId,          'Labour entry',           (id) => prisma.labourEntry.findFirst({ where: { id, ...inProject }, select })],
    [input.marketingBudgetEntryId, 'Marketing budget entry', (id) => prisma.marketingBudgetEntry.findFirst({ where: { id, ...inProject }, select })],
    [input.consultantCostEntryId,  'Consultant cost entry',  (id) => prisma.consultantCostEntry.findFirst({ where: { id, ...inProject }, select })],
  ];

  for (const [value, entity, find] of checks) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !(await find(value))) throw new NotFoundError(entity);
  }
}

function computeStatusFromPayments(
  total: Prisma.Decimal,
  paid: Prisma.Decimal,
  currentStatus: InvoiceStatus,
  dueDate: Date,
): { status: InvoiceStatus; paidAt: Date | null } {
  const now = new Date();

  if (paid.gte(total) && total.gt(0)) {
    return { status: 'paid', paidAt: now };
  }
  if (paid.gt(0) && paid.lt(total)) {
    return { status: 'partially_paid', paidAt: null };
  }
  // No payments: an approved or partially paid invoice past its due date is overdue
  if (paid.isZero() && dueDate < now &&
      (currentStatus === 'approved' || currentStatus === 'partially_paid')) {
    return { status: 'overdue', paidAt: null };
  }
  return { status: currentStatus, paidAt: null };
}

// ─── List ─────────────────────────────────────────────────────────────────────

export interface ListInvoicesFilter {
  projectId?:   string;
  status?:      InvoiceStatus;
  vendorType?:  InvoiceVendorType;
  search?:      string;
  dateFrom?:    string;
  dateTo?:      string;
  overdue?:     boolean;
}

export async function listInvoices(actor: RequestUser, filter: ListInvoicesFilter = {}) {
  // Authorise before any side effect. Throws 403 for roles without financial reads.
  const scope = await requireFinanceReadScope(actor);

  // First, mark approved and partially paid invoices past their due date as
  // overdue (company-wide maintenance)
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  await prisma.invoice.updateMany({
    where: {
      companyId: actor.companyId,
      status:    { in: ['approved', 'partially_paid'] },
      dueDate:   { lt: today },
    },
    data: { status: 'overdue' },
  });

  const where: Record<string, unknown> = {
    companyId: actor.companyId,
  };

  const projectFilter = financeProjectFilter(scope, filter.projectId);
  if (projectFilter !== undefined) where.projectId = projectFilter;
  if (filter.status)     where.status     = filter.status;
  if (filter.vendorType) where.vendorType = filter.vendorType;

  if (filter.dateFrom || filter.dateTo) {
    const dueDateFilter: Record<string, Date> = {};
    if (filter.dateFrom) dueDateFilter.gte = new Date(filter.dateFrom);
    if (filter.dateTo)   dueDateFilter.lte = new Date(filter.dateTo);
    where.dueDate = dueDateFilter;
  }

  if (filter.search) {
    const q = filter.search;
    where.OR = [
      { invoiceNumber: { contains: q, mode: 'insensitive' } },
      { vendorName:    { contains: q, mode: 'insensitive' } },
    ];
  }

  const invoices = await prisma.invoice.findMany({
    where,
    include: {
      project:    { select: { id: true, name: true, code: true } },
      site:       { select: { id: true, name: true } },
      contractor: { select: { id: true, name: true } },
      supplier:   { select: { id: true, name: true } },
      payments:   { select: { amount: true } },
      _count:     { select: { lineItems: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  return invoices;
}

// ─── Get detail ───────────────────────────────────────────────────────────────

export async function getInvoice(invoiceId: string, actor: RequestUser) {
  // Out-of-scope invoices are indistinguishable from missing ones (404).
  return getInvoiceOrThrow(invoiceId, actor);
}

// ─── Create ───────────────────────────────────────────────────────────────────

export async function createInvoice(input: CreateInvoiceInput, actor: RequestUser) {
  if (!canManage(actor)) throw new ForbiddenError('Insufficient permissions to create invoices');

  // Financial write scope: 403 without finance access, 404 outside scope.
  const scope = await requireFinanceReadScope(actor);

  // Validate project belongs to company (and to the actor's finance scope)
  const project = await prisma.project.findFirst({
    where: { id: input.projectId, companyId: actor.companyId },
  });
  if (!project || !isProjectInFinanceScope(scope, project.id)) throw new NotFoundError('Project not found');

  // Every supplied link must belong to this company (and this project).
  await assertInvoiceLinksInScope(input, actor.companyId, project.id);

  // Check invoice number uniqueness
  const existing = await prisma.invoice.findFirst({
    where: { companyId: actor.companyId, invoiceNumber: input.invoiceNumber },
  });
  if (existing) throw new ConflictError(`Invoice number "${input.invoiceNumber}" already exists`);

  const invoice = await prisma.invoice.create({
    data: {
      companyId:              actor.companyId,
      projectId:              input.projectId,
      siteId:                 input.siteId              ?? null,
      invoiceNumber:          input.invoiceNumber,
      vendorType:             input.vendorType,
      contractorId:           input.contractorId         ?? null,
      supplierId:             input.supplierId            ?? null,
      consultantUserId:       input.consultantUserId      ?? null,
      vendorName:             input.vendorName,
      budgetLineItemId:       input.budgetLineItemId      ?? null,
      variationOrderId:       input.variationOrderId      ?? null,
      deliveryRecordId:       input.deliveryRecordId      ?? null,
      labourEntryId:          input.labourEntryId         ?? null,
      marketingBudgetEntryId: input.marketingBudgetEntryId ?? null,
      consultantCostEntryId:  input.consultantCostEntryId  ?? null,
      subtotal:               input.subtotal,
      taxAmount:              input.taxAmount  ?? 0,
      totalAmount:            input.totalAmount,
      currency:               input.currency  ?? 'USD',
      issueDate:              new Date(input.issueDate),
      dueDate:                new Date(input.dueDate),
      notes:                  input.notes     ?? null,
      createdById:            actor.id,
      lineItems: input.lineItems ? {
        create: input.lineItems.map((li) => ({
          companyId:   actor.companyId,
          description: li.description,
          quantity:    li.quantity,
          unitRate:    li.unitRate,
          amount:      li.amount,
          notes:       li.notes ?? null,
        })),
      } : undefined,
    },
    include: INVOICE_INCLUDE,
  });

  await audit(actor, 'create', 'Invoice', invoice.id);
  return invoice;
}

// ─── Update ───────────────────────────────────────────────────────────────────

export async function updateInvoice(invoiceId: string, input: UpdateInvoiceInput, actor: RequestUser) {
  if (!canManage(actor)) throw new ForbiddenError('Insufficient permissions');

  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (!['draft', 'submitted'].includes(invoice.status)) {
    throw new ValidationError('Only draft or submitted invoices can be edited');
  }

  // Every supplied link must belong to this company and the invoice's project.
  await assertInvoiceLinksInScope(input, actor.companyId, invoice.projectId);

  const updated = await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['draft', 'submitted']);

    // Check invoice number uniqueness if changing
    if (input.invoiceNumber && input.invoiceNumber !== invoice.invoiceNumber) {
      const existing = await tx.invoice.findFirst({
        where: { companyId: actor.companyId, invoiceNumber: input.invoiceNumber, id: { not: invoiceId } },
      });
      if (existing) throw new ConflictError(`Invoice number "${input.invoiceNumber}" already exists`);
    }

    return tx.invoice.update({
      where: { id: invoiceId },
      data: {
        invoiceNumber:          input.invoiceNumber          ?? undefined,
        vendorName:             input.vendorName             ?? undefined,
        siteId:                 input.siteId,
        contractorId:           input.contractorId,
        supplierId:             input.supplierId,
        consultantUserId:       input.consultantUserId,
        budgetLineItemId:       input.budgetLineItemId,
        variationOrderId:       input.variationOrderId,
        deliveryRecordId:       input.deliveryRecordId,
        labourEntryId:          input.labourEntryId,
        marketingBudgetEntryId: input.marketingBudgetEntryId,
        consultantCostEntryId:  input.consultantCostEntryId,
        subtotal:               input.subtotal               ?? undefined,
        taxAmount:              input.taxAmount              ?? undefined,
        totalAmount:            input.totalAmount            ?? undefined,
        currency:               input.currency              ?? undefined,
        issueDate:              input.issueDate ? new Date(input.issueDate) : undefined,
        dueDate:                input.dueDate   ? new Date(input.dueDate)   : undefined,
        notes:                  input.notes,
      },
      include: INVOICE_INCLUDE,
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);
  return updated;
}

// ─── Delete ───────────────────────────────────────────────────────────────────

export async function deleteInvoice(invoiceId: string, actor: RequestUser) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can delete invoices');

  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (!['draft', 'cancelled'].includes(invoice.status)) {
    throw new ValidationError('Only draft or cancelled invoices can be deleted');
  }

  await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['draft', 'cancelled']);
    await tx.invoice.delete({ where: { id: invoiceId } });
  });
  await audit(actor, 'delete', 'Invoice', invoiceId);
}

// ─── Status transitions ───────────────────────────────────────────────────────

export async function submitInvoice(invoiceId: string, actor: RequestUser) {
  if (!canManage(actor)) throw new ForbiddenError('Insufficient permissions');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (invoice.status !== 'draft') throw new ValidationError('Only draft invoices can be submitted');

  const updated = await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['draft']);
    return tx.invoice.update({
      where: { id: invoiceId },
      data:  { status: 'submitted' },
      include: INVOICE_INCLUDE,
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);

  if (invoice.createdById) {
    await createNotification({
      companyId:  actor.companyId,
      userId:     invoice.createdById,
      type:       'invoice_status_changed',
      title:      `Invoice ${invoice.invoiceNumber} submitted`,
      body:       `Invoice for ${invoice.vendorName} has been submitted for approval.`,
      entityType: 'Invoice',
      entityId:   invoiceId,
    });
  }
  emitToCompany(actor.companyId, { type: 'invoice_updated', payload: { invoiceId, status: 'submitted' } });

  return updated;
}

export async function approveInvoice(invoiceId: string, actor: RequestUser, seenVersion?: string) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can approve invoices');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (!['submitted', 'draft'].includes(invoice.status)) throw new ValidationError('Invoice must be in draft or submitted state to approve');
  if (!seenVersion) throw new AppError(409, VERSION_REQUIRED, 'INVOICE_VERSION_REQUIRED');

  const updated = await prisma.$transaction(async (tx) => {
    const current = await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['submitted', 'draft']);
    if (new Date(seenVersion).getTime() !== current.updatedAt.getTime()) {
      throw new AppError(409, VERSION_CHANGED, 'INVOICE_CHANGED');
    }
    return tx.invoice.update({
      where: { id: invoiceId },
      data:  { status: 'approved', approvedById: actor.id, approvedAt: new Date() },
      include: INVOICE_INCLUDE,
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);

  if (invoice.createdById) {
    await createNotification({
      companyId:  actor.companyId,
      userId:     invoice.createdById,
      type:       'invoice_status_changed',
      title:      `Invoice ${invoice.invoiceNumber} approved`,
      body:       `Invoice for ${invoice.vendorName} has been approved by ${actor.email}.`,
      entityType: 'Invoice',
      entityId:   invoiceId,
    });
  }
  emitToCompany(actor.companyId, { type: 'invoice_updated', payload: { invoiceId, status: 'approved' } });

  return updated;
}

export async function disputeInvoice(invoiceId: string, notes: string | undefined, actor: RequestUser) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can dispute invoices');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (['paid', 'cancelled'].includes(invoice.status)) throw new ValidationError('Paid or cancelled invoices cannot be disputed');

  const updated = await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, except('paid', 'cancelled'));
    return tx.invoice.update({
      where: { id: invoiceId },
      data:  { status: 'disputed', notes: notes ?? invoice.notes },
      include: INVOICE_INCLUDE,
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);

  if (invoice.createdById) {
    await createNotification({
      companyId:  actor.companyId,
      userId:     invoice.createdById,
      type:       'invoice_status_changed',
      title:      `Invoice ${invoice.invoiceNumber} disputed`,
      body:       `Invoice for ${invoice.vendorName} has been marked as disputed${notes ? `: ${notes}` : '.'}`,
      entityType: 'Invoice',
      entityId:   invoiceId,
    });
  }
  emitToCompany(actor.companyId, { type: 'invoice_updated', payload: { invoiceId, status: 'disputed' } });

  return updated;
}

export async function cancelInvoice(invoiceId: string, actor: RequestUser) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can cancel invoices');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (invoice.status === 'paid') throw new ValidationError('Paid invoices cannot be cancelled');

  const updated = await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, except('paid'));
    return tx.invoice.update({
      where: { id: invoiceId },
      data:  { status: 'cancelled' },
      include: INVOICE_INCLUDE,
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);

  if (invoice.createdById) {
    await createNotification({
      companyId:  actor.companyId,
      userId:     invoice.createdById,
      type:       'invoice_status_changed',
      title:      `Invoice ${invoice.invoiceNumber} cancelled`,
      body:       `Invoice for ${invoice.vendorName} has been cancelled.`,
      entityType: 'Invoice',
      entityId:   invoiceId,
    });
  }
  emitToCompany(actor.companyId, { type: 'invoice_updated', payload: { invoiceId, status: 'cancelled' } });

  return updated;
}

// ─── Line items ───────────────────────────────────────────────────────────────

export async function addLineItem(invoiceId: string, input: CreateLineItemInput, actor: RequestUser) {
  if (!canManage(actor)) throw new ForbiddenError('Insufficient permissions');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (!['draft', 'submitted'].includes(invoice.status)) {
    throw new ValidationError('Line items can only be added to draft or submitted invoices');
  }

  await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['draft', 'submitted']);
    await tx.invoiceLineItem.create({
      data: {
        invoiceId,
        companyId:   actor.companyId,
        description: input.description,
        quantity:    input.quantity,
        unitRate:    input.unitRate,
        amount:      input.amount,
        notes:       input.notes ?? null,
      },
    });
    await touchInvoice(tx, invoiceId);
  });

  await audit(actor, 'update', 'Invoice', invoiceId);
  return getInvoiceOrThrow(invoiceId, actor);
}

export async function deleteLineItem(invoiceId: string, lineItemId: string, actor: RequestUser) {
  if (!canManage(actor)) throw new ForbiddenError('Insufficient permissions');
  const invoice = await getInvoiceOrThrow(invoiceId, actor);
  if (!['draft', 'submitted'].includes(invoice.status)) {
    throw new ValidationError('Line items can only be removed from draft or submitted invoices');
  }

  const item = await prisma.invoiceLineItem.findFirst({
    where: { id: lineItemId, invoiceId },
  });
  if (!item) throw new NotFoundError('Line item not found');

  await prisma.$transaction(async (tx) => {
    await lockInvoiceStatus(tx, invoiceId, actor.companyId, ['draft', 'submitted']);
    await tx.invoiceLineItem.delete({ where: { id: lineItemId } });
    await touchInvoice(tx, invoiceId);
  });
  await audit(actor, 'update', 'Invoice', invoiceId);
}

// ─── Payments ─────────────────────────────────────────────────────────────────

/**
 * Locks the invoice row until the surrounding transaction ends and returns the
 * figures the payment functions work from. Recording and removing payments
 * both start with this, so concurrent payment changes on one invoice are
 * applied one after another and each sees the result of the one before it.
 */
async function lockInvoiceForPayment(tx: Prisma.TransactionClient, invoiceId: string, companyId: string) {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "invoices"
    WHERE "id" = ${invoiceId} AND "companyId" = ${companyId}
    FOR UPDATE`;
  if (locked.length === 0) throw new NotFoundError('Invoice not found');

  return tx.invoice.findUniqueOrThrow({
    where:  { id: invoiceId },
    select: { status: true, totalAmount: true, paidAmount: true, paidAt: true, dueDate: true, currency: true },
  });
}

export async function recordPayment(invoiceId: string, input: RecordPaymentInput, actor: RequestUser) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can record payments');
  const PAYABLE: InvoiceStatus[] = ['approved', 'partially_paid', 'overdue'];
  const PAYABLE_MESSAGE = 'Payments can only be recorded for approved, partially paid, or overdue invoices';
  const current = await getInvoiceOrThrow(invoiceId, actor);
  if (!PAYABLE.includes(current.status)) throw new ValidationError(PAYABLE_MESSAGE);

  // The status and balance checks run on the locked row, inside the same
  // transaction as the writes, so two payments arriving together cannot both
  // be measured against the same starting balance.
  const payment = await prisma.$transaction(async (tx) => {
    const invoice = await lockInvoiceForPayment(tx, invoiceId, actor.companyId);

    if (!PAYABLE.includes(invoice.status)) {
      throw new ConflictError(`This invoice was changed by someone else at the same time and is now ${invoice.status.replace('_', ' ')}. Reload it and try again.`);
    }

    if (!(input.amount > 0)) throw new ValidationError('Payment amount must be greater than zero');
    const amount = new Prisma.Decimal(input.amount);
    if (amount.decimalPlaces() > 2) throw new ValidationError('A payment has at most two decimals.');

    // Added up as decimals: in floating point 2425.79 + 17908.83 is more than 20334.62.
    const total   = invoice.totalAmount;
    const newPaid = invoice.paidAmount.add(amount);

    if (newPaid.gt(total)) {
      throw new ValidationError(`Payment of ${input.amount} would exceed total invoice amount of ${total}`);
    }

    // Create payment record
    const created = await tx.invoicePayment.create({
      data: {
        invoiceId,
        companyId:   actor.companyId,
        amount,
        currency:    invoice.currency,
        paymentDate: new Date(input.paymentDate),
        method:      input.method,
        reference:   input.reference ?? null,
        notes:       input.notes     ?? null,
        recordedById: actor.id,
      },
    });

    // Determine new status
    const { status: newStatus, paidAt } = computeStatusFromPayments(
      total,
      newPaid,
      invoice.status,
      invoice.dueDate,
    );

    // Update invoice paidAmount and status
    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        paidAmount: newPaid,
        status:     newStatus,
        paidAt:     paidAt ?? undefined,
      },
    });

    return created;
  });

  await audit(actor, 'update', 'Invoice', invoiceId);
  return payment;
}

export async function deletePayment(invoiceId: string, paymentId: string, actor: RequestUser) {
  if (!canFinanceApprove(actor)) throw new ForbiddenError('Only finance staff can remove payments');
  await getInvoiceOrThrow(invoiceId, actor);

  const payment = await prisma.invoicePayment.findFirst({
    where: { id: paymentId, invoiceId },
  });
  if (!payment) throw new NotFoundError('Payment record not found');

  await prisma.$transaction(async (tx) => {
    const invoice = await lockInvoiceForPayment(tx, invoiceId, actor.companyId);

    // A concurrent request may have removed this payment while we waited for
    // the lock; it is then gone for this request as well.
    const removed = await tx.invoicePayment.deleteMany({ where: { id: paymentId, invoiceId } });
    if (removed.count === 0) throw new NotFoundError('Payment record not found');

    // Recompute paidAmount from remaining payments
    const remaining = await tx.invoicePayment.aggregate({
      where:  { invoiceId },
      _sum:   { amount: true },
    });
    const newPaid = remaining._sum.amount ?? new Prisma.Decimal(0);
    const total   = invoice.totalAmount;

    // A cancelled invoice stays cancelled and a disputed one in dispute:
    // removing a payment corrects the paid amount, it decides nothing else.
    let newStatus: InvoiceStatus;
    if (invoice.status === 'cancelled' || invoice.status === 'disputed') {
      newStatus = invoice.status;
    } else if (newPaid.gte(total) && total.gt(0)) {
      newStatus = 'paid';
    } else if (newPaid.gt(0)) {
      newStatus = 'partially_paid';
    } else {
      newStatus = 'approved';
    }

    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        paidAmount: newPaid,
        status:     newStatus,
        paidAt:     newPaid.gte(total) ? invoice.paidAt : null,
      },
    });
  });

  await audit(actor, 'update', 'Invoice', invoiceId);
}

// ─── Summary ──────────────────────────────────────────────────────────────────
//
// Money follows utils/invoice-balance (the same rule as the dashboard and the
// invoice report): totalOutstanding / overdueValue are the unpaid balance of
// owed invoices (not draft, cancelled or disputed), totalInDispute is the
// unpaid balance of disputed invoices (separate), and amounts in different
// currencies are never added together. byCurrency has one entry per currency;
// the top-level money figures and the byStatus / byVendorType values are the
// company currency's (named in `currency`). Counts cover every invoice in scope.

export interface InvoiceCurrencySummary {
  currency:         string;
  totalValue:       number;
  totalPaid:        number;
  outstanding:      number;
  inDispute:        number;
  overdueValue:     number;
}

export interface InvoiceSummary {
  currency:         string;
  totalCount:       number;
  totalValue:       number;
  totalPaid:        number;
  totalOutstanding: number;
  totalInDispute:   number;
  overdueCount:     number;
  overdueValue:     number;
  byCurrency:       InvoiceCurrencySummary[];
  byStatus:         Record<string, { count: number; value: number }>;
  byVendorType:     Record<string, { count: number; value: number }>;
}

export async function getInvoiceSummary(actor: RequestUser, projectId?: string): Promise<InvoiceSummary> {
  const scope = await requireFinanceReadScope(actor);

  const where: Record<string, unknown> = { companyId: actor.companyId };
  const projectFilter = financeProjectFilter(scope, projectId);
  if (projectFilter !== undefined) where.projectId = projectFilter;

  const [invoices, company] = await Promise.all([
    prisma.invoice.findMany({
      where,
      select: { status: true, totalAmount: true, paidAmount: true, currency: true, vendorType: true },
    }),
    prisma.company.findUnique({ where: { id: actor.companyId }, select: { currency: true } }),
  ]);
  const currency = company?.currency ?? '';

  const totals = invoiceTotalsByCurrency(invoices);
  const own    = totalsForCurrency(totals, currency);

  // Count every invoice; add values only for invoices in the company currency.
  const tally = (map: Map<string, { count: number; value: Prisma.Decimal }>, key: string, inv: typeof invoices[number]) => {
    const t = map.get(key) ?? { count: 0, value: new Prisma.Decimal(0) };
    t.count++;
    if (inv.currency === currency) t.value = t.value.add(inv.totalAmount);
    map.set(key, t);
  };
  const byStatus     = new Map<string, { count: number; value: Prisma.Decimal }>();
  const byVendorType = new Map<string, { count: number; value: Prisma.Decimal }>();
  for (const inv of invoices) {
    tally(byStatus, inv.status, inv);
    tally(byVendorType, inv.vendorType, inv);
  }
  const plain = (map: Map<string, { count: number; value: Prisma.Decimal }>) =>
    Object.fromEntries(Array.from(map, ([k, v]) => [k, { count: v.count, value: toCents(v.value) }]));

  return {
    currency,
    totalCount:       invoices.length,
    totalValue:       toCents(own.totalValue),
    totalPaid:        toCents(own.totalPaid),
    totalOutstanding: toCents(own.outstanding),
    totalInDispute:   toCents(own.inDispute),
    overdueCount:     invoices.filter((i) => i.status === 'overdue').length,
    overdueValue:     toCents(own.overdueValue),
    byCurrency:       totals.map((t) => ({
      currency:     t.currency,
      totalValue:   toCents(t.totalValue),
      totalPaid:    toCents(t.totalPaid),
      outstanding:  toCents(t.outstanding),
      inDispute:    toCents(t.inDispute),
      overdueValue: toCents(t.overdueValue),
    })),
    byStatus:         plain(byStatus),
    byVendorType:     plain(byVendorType),
  };
}
