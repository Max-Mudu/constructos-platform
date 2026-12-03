import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';
import { getAccessibleProjectIds, getAccessibleSiteIds } from '../middleware/requireProjectAccess';
import { RequestUser } from '../types';
import { labourCostByCurrency } from '../utils/labour-cost';
import { invoiceBalance, invoiceTotalsByCurrency, InvoiceCurrencyTotals } from '../utils/invoice-balance';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ReportFilters {
  projectId?: string;
  siteId?: string;
  startDate?: string;
  endDate?: string;
}

export interface ReportData {
  title:       string;
  subtitle:    string;
  generatedAt: string;
  filters:     Record<string, string>;
  summary:     Array<{ label: string; value: string }>;
  columns:     string[];
  rows:        string[][];
}

export type ReportType =
  | 'labour'
  | 'budget'
  | 'invoices'
  | 'deliveries'
  | 'contractors'
  | 'consultants'
  | 'project-health'
  | 'daily-site-report';

// ─── RBAC map ─────────────────────────────────────────────────────────────────

const REPORT_ROLES: Record<ReportType, string[]> = {
  'labour':         ['company_admin', 'finance_officer', 'project_manager', 'site_supervisor'],
  // Financial reports: contractor / consultant / site_supervisor never allowed.
  'budget':         ['company_admin', 'finance_officer', 'project_manager'],
  'invoices':       ['company_admin', 'finance_officer', 'project_manager'],
  'deliveries':     ['company_admin', 'finance_officer', 'project_manager', 'site_supervisor'],
  'contractors':    ['company_admin', 'project_manager', 'site_supervisor'],
  'consultants':    ['company_admin', 'project_manager', 'consultant'],
  'project-health':      ['company_admin', 'finance_officer', 'project_manager'],
  'daily-site-report':  ['company_admin', 'project_manager', 'site_supervisor', 'finance_officer'],
};

/**
 * Reports that are wholly financial (invoice values, budget / spend figures).
 * Besides the role gate, the caller must pass canViewFinancialData() (same
 * canViewFinance model as requireFinanceAccess); project_managers are further
 * limited to member projects by the project scope below.
 *
 * The labour report is operational but carries wage fields (Daily Rate,
 * Currency, Total Cost): those are stripped for callers failing
 * canViewFinancialData() — see labourReport and the mobile /labour list.
 */
const FINANCIAL_REPORTS: ReadonlySet<ReportType> = new Set<ReportType>([
  'invoices', 'budget', 'project-health',
]);

const FINANCE_COMPANY_WIDE_ROLES: ReadonlySet<string> = new Set([
  'super_admin', 'company_admin', 'finance_officer',
]);

/**
 * Whether the caller may see money: company_admin / finance_officer (and
 * super_admin) always; project_manager only with canViewFinance. Every other
 * role — including a site_supervisor carrying the flag — never.
 * Never inferred from project membership.
 */
export function canViewFinancialData(actor: RequestUser): boolean {
  if (FINANCE_COMPANY_WIDE_ROLES.has(actor.role)) return true;
  return actor.role === 'project_manager' && actor.canViewFinance === true;
}

export interface ReportRequestContext {
  ipAddress?: string;
  userAgent?: string;
}

export function assertReportAccess(type: ReportType, actor: RequestUser): void {
  const allowed = REPORT_ROLES[type];
  if (!allowed.includes(actor.role)) {
    throw new ForbiddenError(`Role '${actor.role}' cannot access the ${type} report`);
  }
}

/**
 * Finance-flag check for financial reports, equivalent to requireFinanceAccess:
 * denials and successful accesses are both audit-logged.
 */
async function assertFinancialReportAccess(
  type: ReportType,
  actor: RequestUser,
  ctx: ReportRequestContext,
): Promise<void> {
  if (!FINANCIAL_REPORTS.has(type)) return;

  const allowed = canViewFinancialData(actor);

  await prisma.auditLog.create({
    data: {
      companyId:  actor.companyId,
      userId:     actor.id,
      userEmail:  actor.email,
      userRole:   actor.role,
      action:     allowed ? 'view_finance' : 'permission_denied',
      entityType: 'finance',
      entityId:   `report:${type}`,
      ipAddress:  ctx.ipAddress,
      userAgent:  ctx.userAgent,
    },
  });

  if (!allowed) {
    throw new AppError(403, 'Finance access denied', 'FINANCE_ACCESS_DENIED');
  }
}

// ─── Project / site scope ─────────────────────────────────────────────────────

/**
 * The set of projects/sites a caller may read in a report or list.
 *  - projectIds === null  → every project in the caller's company
 *  - siteRestrictions     → per-project site allow-lists (getAccessibleSiteIds:
 *                           site_supervisor; also viewer/consultant under SITE_SCOPE_STRICT)
 *  - projectId / siteId   → validated, in-scope filters supplied by the caller
 */
export interface ReadScope {
  companyId:        string;
  projectIds:       string[] | null;
  siteRestrictions: Map<string, string[]>;
  projectId?:       string;
  siteId?:          string;
}

/**
 * Resolves and validates the caller's read scope.
 * A supplied projectId/siteId that is outside the caller's company, outside
 * their memberships, outside their assigned sites, or (for siteId) not inside
 * the supplied project → NotFoundError (404, never reveals existence).
 */
export async function resolveReadScope(
  actor: RequestUser,
  requested: { projectId?: string; siteId?: string },
): Promise<ReadScope> {
  const { companyId } = actor;
  const memberProjectIds = await getAccessibleProjectIds(companyId, actor.id, actor.role);

  const inProjectScope = (id: string): boolean =>
    memberProjectIds === null || memberProjectIds.includes(id);

  let projectId: string | undefined;
  if (requested.projectId) {
    const project = await prisma.project.findFirst({
      where:  { id: requested.projectId, companyId },
      select: { id: true },
    });
    if (!project || !inProjectScope(project.id)) throw new NotFoundError('Project');
    projectId = project.id;
  }

  let siteId: string | undefined;
  if (requested.siteId) {
    const site = await prisma.jobSite.findFirst({
      where:  { id: requested.siteId, companyId, ...(projectId && { projectId }) },
      select: { id: true, projectId: true },
    });
    if (!site || !inProjectScope(site.projectId)) throw new NotFoundError('Site');
    const allowedSites = await getAccessibleSiteIds(site.projectId, actor.id, actor.role);
    if (allowedSites !== null && !allowedSites.includes(site.id)) throw new NotFoundError('Site');
    siteId    = site.id;
    projectId = site.projectId;
  }

  // Per-project site allow-lists for site-scoped roles (getAccessibleSiteIds).
  const siteRestrictions = new Map<string, string[]>();
  if (!siteId && memberProjectIds !== null) {
    const candidates = projectId ? [projectId] : memberProjectIds;
    for (const pid of candidates) {
      const allowedSites = await getAccessibleSiteIds(pid, actor.id, actor.role);
      if (allowedSites !== null) siteRestrictions.set(pid, allowedSites);
    }
  }

  return { companyId, projectIds: memberProjectIds, siteRestrictions, projectId, siteId };
}

type IdFilter = string | { in: string[] };
interface ScopeClause { projectId?: IdFilter; siteId?: IdFilter }
export type ScopeWhere = ScopeClause & { AND?: Array<{ OR: ScopeClause[] }> };

/**
 * Prisma `where` fragment restricting a model with projectId (+ optional siteId)
 * columns to the scope. Spread it into the model's where clause together with
 * `companyId`. Uses an AND wrapper when an OR is needed so it never collides
 * with a caller's own OR.
 */
export function scopeWhere(
  scope: ReadScope,
  opts: { siteColumn?: boolean } = { siteColumn: true },
): ScopeWhere {
  const siteColumn = opts.siteColumn !== false;

  if (!siteColumn) {
    // Project-level data (no site column): project membership is sufficient,
    // matching requireProjectAccess (a site-scoped membership grants project-level read).
    if (scope.projectId) return { projectId: scope.projectId };
    return scope.projectIds === null ? {} : { projectId: { in: scope.projectIds } };
  }

  if (scope.siteId) return { projectId: scope.projectId, siteId: scope.siteId };

  const restrictedClause = (pid: string): ScopeClause => {
    const sites = scope.siteRestrictions.get(pid);
    return sites ? { projectId: pid, siteId: { in: sites } } : { projectId: pid };
  };

  if (scope.projectId) return restrictedClause(scope.projectId);
  if (scope.projectIds === null) return {};

  const unrestricted = scope.projectIds.filter((pid) => !scope.siteRestrictions.has(pid));
  const restricted   = scope.projectIds.filter((pid) =>  scope.siteRestrictions.has(pid));
  if (restricted.length === 0) return { projectId: { in: unrestricted } };

  return {
    AND: [{
      OR: [
        { projectId: { in: unrestricted } },
        ...restricted.map(restrictedClause),
      ],
    }],
  };
}

/**
 * scopeWhere for consultant instructions, whose siteId is optional. Where the
 * scope restricts a project to some sites (only under SITE_SCOPE_STRICT for
 * the roles that can run this report), project-level instructions (siteId
 * null) and instructions the actor issued stay in scope, matching
 * instruction.service. With no restriction this is exactly scopeWhere(scope).
 */
export function instructionScopeWhere(
  scope: ReadScope,
  actorId: string,
): Prisma.ConsultantInstructionWhereInput {
  if (scope.siteId || scope.siteRestrictions.size === 0) {
    return scopeWhere(scope) as Prisma.ConsultantInstructionWhereInput;
  }
  const projectIds = scope.projectId ? [scope.projectId] : (scope.projectIds ?? []);
  const unrestricted = projectIds.filter((pid) => !scope.siteRestrictions.has(pid));
  const restricted   = projectIds.filter((pid) =>  scope.siteRestrictions.has(pid));
  const clauses: Prisma.ConsultantInstructionWhereInput[] = [];
  if (unrestricted.length > 0) clauses.push({ projectId: { in: unrestricted } });
  for (const pid of restricted) {
    clauses.push({
      projectId: pid,
      OR: [
        { siteId: { in: scope.siteRestrictions.get(pid) ?? [] } },
        { siteId: null },
        { issuedById: actorId },
      ],
    });
  }
  return { AND: [{ OR: clauses }] };
}

/** Same as scopeWhere, for the Project model itself (keyed by `id`). */
function projectScopeWhere(scope: ReadScope): { id?: IdFilter } {
  if (scope.projectId) return { id: scope.projectId };
  if (scope.projectIds === null) return {};
  return { id: { in: scope.projectIds } };
}

function scopedFilters(filters: ReportFilters, scope: ReadScope): ReportFilters {
  return { ...filters, projectId: scope.projectId, siteId: scope.siteId };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmt(n: number, decimals = 2): string {
  return n.toFixed(decimals);
}

function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  return dt.toISOString().slice(0, 10);
}

function buildDateFilter(filters: ReportFilters): { gte?: Date; lte?: Date } | undefined {
  if (!filters.startDate && !filters.endDate) return undefined;
  const range: { gte?: Date; lte?: Date } = {};
  if (filters.startDate) range.gte = new Date(filters.startDate);
  if (filters.endDate)   range.lte = new Date(filters.endDate);
  return range;
}

function buildActiveFilters(filters: ReportFilters): Record<string, string> {
  const result: Record<string, string> = {};
  if (filters.projectId) result['Project ID'] = filters.projectId;
  if (filters.siteId)    result['Site ID']    = filters.siteId;
  if (filters.startDate) result['From']       = filters.startDate;
  if (filters.endDate)   result['To']         = filters.endDate;
  return result;
}

// ─── Report functions ─────────────────────────────────────────────────────────

export async function labourReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;
  const dateRange = buildDateFilter(filters);

  const entries = await prisma.labourEntry.findMany({
    where: {
      companyId,
      ...scopeWhere(scope),
      ...(dateRange          && { date: dateRange }),
    },
    include: {
      worker: { select: { firstName: true, lastName: true, trade: true } },
    },
    orderBy: [{ date: 'desc' }],
  });

  const totalHours = entries.reduce((s, e) => s + Number(e.hoursWorked), 0);

  // Wage / rate / cost fields are financial: only for canViewFinancialData() callers.
  const showWages = canViewFinancialData(actor);

  const summary = [
    { label: 'Total Entries',  value: String(entries.length) },
    { label: 'Total Hours',    value: fmt(totalHours, 1) },
  ];
  if (showWages) {
    // hours / 8 x daily rate per entry (utils/labour-cost), one figure per
    // currency: "2718.75 KES + 4562.50 USD". Never summed across currencies.
    const totals = labourCostByCurrency(entries);
    const value = totals.length === 0
      ? fmt(0)
      : totals.map((t) => `${t.total.toFixed(2, Prisma.Decimal.ROUND_HALF_UP)} ${t.currency}`).join(' + ');
    summary.push({ label: 'Total Cost', value });
  }

  const rows = entries.map((e) => [
    fmtDate(e.date),
    `${e.worker.firstName} ${e.worker.lastName}`,
    e.worker.trade ?? '',
    fmt(Number(e.hoursWorked), 1),
    ...(showWages ? [fmt(Number(e.dailyRate)), e.currency] : []),
    e.notes ?? '',
  ]);

  return {
    title:       'Labour Report',
    subtitle:    `Company labour entries${filters.projectId ? ' for project' : ''}`,
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary,
    columns: showWages
      ? ['Date', 'Worker', 'Trade', 'Hours', 'Daily Rate', 'Currency', 'Notes']
      : ['Date', 'Worker', 'Trade', 'Hours', 'Notes'],
    rows,
  };
}

export async function budgetReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;

  const budgets = await prisma.budget.findMany({
    where: {
      companyId,
      ...scopeWhere(scope, { siteColumn: false }),
    },
    include: {
      project: { select: { name: true } },
      lineItems: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  let totalBudgeted = 0;
  let totalSpent    = 0;
  const rows: string[][] = [];

  for (const budget of budgets) {
    for (const li of budget.lineItems) {
      const budgeted = Number(li.budgetedAmount);
      const spent    = Number(li.actualSpend);
      totalBudgeted += budgeted;
      totalSpent    += spent;
      rows.push([
        budget.project.name,
        budget.name,
        li.category,
        li.description,
        fmt(budgeted),
        fmt(Number(li.committedAmount)),
        fmt(spent),
        fmt(budgeted - spent),
        li.currency,
      ]);
    }
  }

  return {
    title:       'Budget Report',
    subtitle:    'Budget line items and spend summary',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Budgets',         value: String(budgets.length) },
      { label: 'Total Budgeted',  value: fmt(totalBudgeted) },
      { label: 'Total Spent',     value: fmt(totalSpent) },
      { label: 'Total Remaining', value: fmt(totalBudgeted - totalSpent) },
    ],
    columns: [
      'Project', 'Budget', 'Category', 'Description',
      'Budgeted', 'Committed', 'Actual Spend', 'Remaining', 'Currency',
    ],
    rows,
  };
}

export async function invoiceReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;
  const dateRange = buildDateFilter(filters);

  const invoices = await prisma.invoice.findMany({
    where: {
      companyId,
      ...scopeWhere(scope),
      ...(dateRange          && { issueDate: dateRange }),
    },
    include: {
      project: { select: { name: true } },
    },
    orderBy: { issueDate: 'desc' },
  });

  let overdue = 0;

  const rows = invoices.map((inv) => {
    const total = Number(inv.totalAmount);
    const paid  = Number(inv.paidAmount);
    const { outstanding, inDispute } = invoiceBalance(inv);
    if (inv.status === 'overdue') overdue++;
    return [
      inv.invoiceNumber,
      inv.project.name,
      inv.vendorName,
      inv.vendorType,
      inv.status,
      fmtDate(inv.issueDate),
      fmtDate(inv.dueDate),
      fmt(total),
      fmt(paid),
      outstanding.toFixed(2),
      inDispute.toFixed(2),
      inv.currency,
    ];
  });

  // Value, paid and outstanding per currency (utils/invoice-balance, the
  // dashboard's rule): "255000.00 KES + 350.00 USD", never one mixed sum.
  // Outstanding is the unpaid balance of owed invoices (not draft, cancelled
  // or disputed); In Dispute is the disputed invoices' unpaid balance. The
  // rows follow the same rule, so each column adds up to its summary line.
  const totals = invoiceTotalsByCurrency(invoices);
  const perCurrency = (pick: (t: InvoiceCurrencyTotals) => Prisma.Decimal) => totals.length === 0
    ? fmt(0)
    : totals.map((t) => `${pick(t).toFixed(2, Prisma.Decimal.ROUND_HALF_UP)} ${t.currency}`).join(' + ');

  return {
    title:       'Invoice Report',
    subtitle:    'Invoice status and payment summary',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Total Invoices',  value: String(invoices.length) },
      { label: 'Total Value',     value: perCurrency((t) => t.totalValue) },
      { label: 'Total Paid',      value: perCurrency((t) => t.totalPaid) },
      { label: 'Outstanding',     value: perCurrency((t) => t.outstanding) },
      { label: 'In Dispute',      value: perCurrency((t) => t.inDispute) },
      { label: 'Overdue',         value: String(overdue) },
    ],
    columns: [
      'Invoice #', 'Project', 'Vendor', 'Vendor Type', 'Status',
      'Issue Date', 'Due Date', 'Total', 'Paid', 'Outstanding', 'In Dispute', 'Currency',
    ],
    rows,
  };
}

export async function deliveryReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;
  const dateRange = buildDateFilter(filters);

  const deliveries = await prisma.deliveryRecord.findMany({
    where: {
      companyId,
      ...scopeWhere(scope),
      ...(dateRange          && { deliveryDate: dateRange }),
    },
    include: {
      project: { select: { name: true } },
      site:    { select: { name: true } },
    },
    orderBy: { deliveryDate: 'desc' },
  });

  let rejected = 0;
  let pendingInspection = 0;

  const rows = deliveries.map((d) => {
    if (d.acceptanceStatus === 'rejected') rejected++;
    if (d.inspectionStatus === 'pending')  pendingInspection++;
    return [
      fmtDate(d.deliveryDate),
      d.project.name,
      d.site.name,
      d.supplierName,
      d.itemDescription,
      d.unitOfMeasure,
      String(d.quantityOrdered),
      String(d.quantityDelivered),
      d.conditionOnArrival ?? '',
      d.inspectionStatus,
      d.acceptanceStatus ?? '',
    ];
  });

  return {
    title:       'Delivery Report',
    subtitle:    'Delivery records and inspection status',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Total Deliveries',   value: String(deliveries.length) },
      { label: 'Pending Inspection', value: String(pendingInspection) },
      { label: 'Rejected',           value: String(rejected) },
    ],
    columns: [
      'Date', 'Project', 'Site', 'Supplier', 'Item', 'Unit',
      'Ordered', 'Delivered', 'Condition', 'Inspection', 'Acceptance',
    ],
    rows,
  };
}

export async function contractorReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;

  const contractors = await prisma.contractor.findMany({
    where: { companyId, isActive: true },
    include: {
      schedules: {
        // Contractor schedules have no site column: count only in-scope projects.
        where: { companyId, status: 'active', ...scopeWhere(scope, { siteColumn: false }) },
        select: { id: true, projectId: true },
      },
    },
    orderBy: { name: 'asc' },
  });

  const rows = contractors.map((c) => [
    c.name,
    c.contactPerson ?? '',
    c.email         ?? '',
    c.phone         ?? '',
    c.tradeSpecialization   ?? '',
    c.registrationNumber    ?? '',
    String(c.schedules.length),
  ]);

  const totalActive = contractors.filter((c) => c.schedules.length > 0).length;

  return {
    title:       'Contractor Report',
    subtitle:    'Active contractors and schedule summary',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Total Contractors',      value: String(contractors.length) },
      { label: 'With Active Schedules',  value: String(totalActive) },
    ],
    columns: [
      'Name', 'Contact Person', 'Email', 'Phone',
      'Trade / Specialization', 'Registration #', 'Active Schedules',
    ],
    rows,
  };
}

export async function consultantReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;
  const dateRange = buildDateFilter(filters);

  const instructions = await prisma.consultantInstruction.findMany({
    where: {
      companyId,
      ...instructionScopeWhere(scope, actor.id),
      ...(dateRange          && { issuedDate: dateRange }),
    },
    include: {
      project:  { select: { name: true } },
      issuedBy: { select: { firstName: true, lastName: true } },
    },
    orderBy: { issuedDate: 'desc' },
  });

  let open     = 0;
  let critical = 0;
  let resolved = 0;

  const rows = instructions.map((i) => {
    if (['open', 'acknowledged', 'in_progress'].includes(i.status)) open++;
    if (i.priority === 'critical' && !['resolved', 'rejected'].includes(i.status)) critical++;
    if (i.status === 'resolved') resolved++;
    return [
      fmtDate(i.issuedDate),
      i.project.name,
      i.type,
      i.title,
      i.priority,
      i.status,
      `${i.issuedBy.firstName} ${i.issuedBy.lastName}`,
      i.targetActionDate ? fmtDate(i.targetActionDate) : '',
    ];
  });

  return {
    title:       'Consultant Instructions Report',
    subtitle:    'Instructions issued and resolution status',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Total Instructions', value: String(instructions.length) },
      { label: 'Open',               value: String(open) },
      { label: 'Critical',           value: String(critical) },
      { label: 'Resolved',           value: String(resolved) },
    ],
    columns: [
      'Issued Date', 'Project', 'Type', 'Title',
      'Priority', 'Status', 'Issued By', 'Target Date',
    ],
    rows,
  };
}

export async function projectHealthReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;

  const projectWhere = {
    companyId,
    ...projectScopeWhere(scope),
  };

  const projects = await prisma.project.findMany({
    where: projectWhere,
    select: {
      id: true, name: true, code: true, status: true,
      location: true, startDate: true, endDate: true,
    },
  });

  const projectIds = projects.map((p) => p.id);

  // Batch counts per project
  const [invoiceRows, budgetRows, deliveryRows, instructionRows] = await Promise.all([
    prisma.invoice.groupBy({
      by: ['projectId', 'currency'],
      where: { companyId, projectId: { in: projectIds } },
      _count: { _all: true },
      _sum:   { totalAmount: true },
      orderBy: [{ projectId: 'asc' }, { currency: 'asc' }],
    }),
    prisma.budget.findMany({
      where: { companyId, projectId: { in: projectIds } },
      include: { lineItems: { select: { budgetedAmount: true, actualSpend: true } } },
    }),
    prisma.deliveryRecord.groupBy({
      by: ['projectId'],
      where: { companyId, projectId: { in: projectIds } },
      _count: { _all: true },
    }),
    prisma.consultantInstruction.groupBy({
      by: ['projectId', 'status'],
      where: {
        companyId,
        projectId: { in: projectIds },
        status: { in: ['open', 'acknowledged', 'in_progress'] },
      },
      _count: { _all: true },
    }),
  ]);

  // Index counts by projectId
  // Invoice value: one amount per currency ("1500.25 KES + 20.00 USD").
  const invoiceByProject: Record<string, { count: number; value: string }> = {};
  for (const r of invoiceRows) {
    const prev   = invoiceByProject[r.projectId];
    const amount = `${(r._sum.totalAmount ?? new Prisma.Decimal(0)).toFixed(2)} ${r.currency}`;
    invoiceByProject[r.projectId] = {
      count: (prev?.count ?? 0) + r._count._all,
      value: prev ? `${prev.value} + ${amount}` : amount,
    };
  }

  const budgetByProject: Record<string, { budgeted: number; spent: number }> = {};
  for (const b of budgetRows) {
    if (!budgetByProject[b.projectId]) budgetByProject[b.projectId] = { budgeted: 0, spent: 0 };
    for (const li of b.lineItems) {
      budgetByProject[b.projectId].budgeted += Number(li.budgetedAmount);
      budgetByProject[b.projectId].spent    += Number(li.actualSpend);
    }
  }

  const deliveryByProject: Record<string, number> = {};
  for (const r of deliveryRows) {
    deliveryByProject[r.projectId] = r._count._all;
  }

  const openInstructionsByProject: Record<string, number> = {};
  for (const r of instructionRows) {
    openInstructionsByProject[r.projectId] =
      (openInstructionsByProject[r.projectId] ?? 0) + r._count._all;
  }

  const rows = projects.map((p) => {
    const inv  = invoiceByProject[p.id]  ?? { count: 0, value: fmt(0) };
    const bud  = budgetByProject[p.id]   ?? { budgeted: 0, spent: 0 };
    const del  = deliveryByProject[p.id] ?? 0;
    const inst = openInstructionsByProject[p.id] ?? 0;
    return [
      p.name,
      p.code ?? '',
      p.status,
      p.location ?? '',
      fmtDate(p.startDate),
      fmtDate(p.endDate),
      String(inv.count),
      inv.value,
      fmt(bud.budgeted),
      fmt(bud.spent),
      String(del),
      String(inst),
    ];
  });

  const active    = projects.filter((p) => p.status === 'active').length;
  const completed = projects.filter((p) => p.status === 'completed').length;

  return {
    title:       'Project Health Report',
    subtitle:    'Project status, budget and activity overview',
    generatedAt: new Date().toISOString(),
    filters:     buildActiveFilters(filters),
    summary: [
      { label: 'Total Projects',     value: String(projects.length) },
      { label: 'Active',             value: String(active) },
      { label: 'Completed',          value: String(completed) },
    ],
    columns: [
      'Project', 'Code', 'Status', 'Location',
      'Start Date', 'End Date', 'Invoices', 'Invoice Value',
      'Budget', 'Spent', 'Deliveries', 'Open Instructions',
    ],
    rows,
  };
}

// ─── Daily Site Report ────────────────────────────────────────────────────────

function assertDailySiteReportParams(
  filters: ReportFilters,
): asserts filters is ReportFilters & { projectId: string; siteId: string; startDate: string } {
  if (!filters.projectId) throw new ValidationError('projectId is required for daily-site-report');
  if (!filters.siteId)    throw new ValidationError('siteId is required for daily-site-report');
  if (!filters.startDate) throw new ValidationError('startDate (the report date) is required for daily-site-report');
}

export async function dailySiteReport(
  actor: RequestUser,
  filters: ReportFilters,
  scope: ReadScope,
): Promise<ReportData> {
  const { companyId } = actor;

  assertDailySiteReportParams(filters);

  const { projectId, siteId, startDate } = filters;

  const dayStart = new Date(startDate + 'T00:00:00.000Z');
  const dayEnd   = new Date(startDate + 'T00:00:00.000Z');
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

  const [
    attendanceRows,
    labourAgg,
    overtimeEntriesToday,
    deliveriesReceivedCount,
    pendingDeliveriesCount,
    materialUsageAgg,
    lowStockCandidates,
    openInstructionsCount,
    criticalInstructionsCount,
    scheduleTasks,
    scheduleActivities,
    usageTransactions,
  ] = await Promise.all([
    prisma.attendanceRecord.groupBy({
      by:    ['status'],
      where: { companyId, projectId, siteId, date: { gte: dayStart, lt: dayEnd } },
      _count: { _all: true },
    }),
    prisma.labourEntry.aggregate({
      where: { companyId, projectId, siteId, date: { gte: dayStart, lt: dayEnd } },
      _sum:  { hoursWorked: true },
    }),
    prisma.labourEntry.count({
      where: { companyId, projectId, siteId, date: { gte: dayStart, lt: dayEnd }, hoursWorked: { gt: 8 } },
    }),
    prisma.deliveryRecord.count({
      where: { companyId, projectId, siteId, deliveryDate: { gte: dayStart, lt: dayEnd } },
    }),
    prisma.deliveryRecord.count({
      where: {
        companyId, projectId, siteId,
        OR: [{ inspectionStatus: 'pending' }, { acceptanceStatus: null }],
      },
    }),
    prisma.inventoryTransaction.aggregate({
      where: { companyId, siteId, type: 'usage_out', createdAt: { gte: dayStart, lt: dayEnd } },
      _count: { _all: true },
      _sum:   { quantity: true },
    }),
    prisma.siteInventory.findMany({
      where:  { companyId, siteId, lowStockThreshold: { not: null } },
      select: { materialName: true, currentQuantity: true, unitOfMeasure: true, lowStockThreshold: true },
    }),
    prisma.consultantInstruction.count({
      where: {
        companyId, projectId,
        OR:     [{ siteId }, { siteId: null }],
        status: { in: ['open', 'acknowledged', 'in_progress'] },
      },
    }),
    prisma.consultantInstruction.count({
      where: {
        companyId, projectId,
        OR:       [{ siteId }, { siteId: null }],
        priority: 'critical',
        status:   { notIn: ['resolved', 'rejected'] },
      },
    }),
    prisma.scheduleTask.findMany({
      where:  { companyId, projectId, siteId },
      select: {
        title:           true,
        status:          true,
        plannedEndDate:  true,
        actualStartDate: true,
        actualEndDate:   true,
        plannedProgress: true,
        actualProgress:  true,
        delayReason:     true,
        comments:        true,
      },
    }),
    prisma.scheduleActivity.findMany({
      where: {
        createdAt: { gte: dayStart, lt: dayEnd },
        task:      { companyId, projectId, siteId },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        type:      true,
        newValue:  true,
        createdAt: true,
        task: { select: { title: true } },
        user: { select: { firstName: true, lastName: true } },
      },
    }),
    prisma.inventoryTransaction.findMany({
      where: {
        companyId,
        siteId,
        type:      'usage_out',
        createdAt: { gte: dayStart, lt: dayEnd },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        quantity:      true,
        unitOfMeasure: true,
        usageReason:   true,
        workArea:      true,
        note:          true,
        createdAt:     true,
        inventory:     { select: { materialName: true } },
        performedBy:   { select: { firstName: true, lastName: true } },
      },
    }),
  ]);

  // ── Procurement risk (site-scoped) ────────────────────────────────────────
  const thirtyDaysBeforeReport = new Date(dayStart);
  thirtyDaysBeforeReport.setDate(thirtyDaysBeforeReport.getDate() - 30);

  const [
    pendingDeliveriesForSite,
    rejectedDeliveriesForSite,
    damagedDeliveriesForSite,
    pendingDeliveryItems,
  ] = await Promise.all([
    prisma.deliveryRecord.count({
      where: { companyId, projectId, siteId, inspectionStatus: 'pending' },
    }),
    prisma.deliveryRecord.count({
      where: {
        companyId, projectId, siteId,
        acceptanceStatus: 'rejected',
        deliveryDate: { gte: thirtyDaysBeforeReport },
      },
    }),
    prisma.deliveryRecord.count({
      where: {
        companyId, projectId, siteId,
        conditionOnArrival: { in: ['damaged', 'partial', 'incorrect'] },
        deliveryDate: { gte: thirtyDaysBeforeReport },
      },
    }),
    prisma.deliveryRecord.findMany({
      where:  { companyId, projectId, siteId, inspectionStatus: 'pending' },
      select: { itemDescription: true },
    }),
  ]);

  // ── Attendance breakdown ─────────────────────────────────────────────────
  const byStatus: Record<string, number> = {};
  for (const r of attendanceRows) byStatus[r.status] = r._count._all;
  const workersPresent = byStatus['present']  ?? 0;
  const workersLate    = byStatus['late']     ?? 0;
  const workersHalfDay = byStatus['half_day'] ?? 0;
  const workersAbsent  = byStatus['absent']   ?? 0;
  const workersExcused = byStatus['excused']  ?? 0;
  const workersOnSite  = workersPresent + workersLate + workersHalfDay;
  const totalMarked    = workersOnSite + workersAbsent + workersExcused;
  const attendanceRateToday = totalMarked > 0
    ? Math.round((workersOnSite / totalMarked) * 100)
    : 0;
  const lateWorkersToday = workersLate;

  // ── Labour ───────────────────────────────────────────────────────────────
  const labourHoursToday = Number(labourAgg._sum.hoursWorked ?? 0);

  // ── Materials consumed ───────────────────────────────────────────────────
  const materialsCount    = materialUsageAgg._count._all;
  const materialsQtyTotal = Math.abs(Number(materialUsageAgg._sum.quantity ?? 0));

  // ── Low stock ────────────────────────────────────────────────────────────
  const lowStockCount = lowStockCandidates.filter(
    (i) => Number(i.currentQuantity) <= Number(i.lowStockThreshold!),
  ).length;

  const pendingItemSet = new Set(
    pendingDeliveryItems.map((d) => d.itemDescription.toLowerCase().trim()),
  );
  const materialsWithNoDeliveryCount = lowStockCandidates.filter(
    (i) =>
      Number(i.currentQuantity) <= Number(i.lowStockThreshold!) &&
      !pendingItemSet.has(i.materialName.toLowerCase().trim()),
  ).length;

  // ── Schedule tasks ───────────────────────────────────────────────────────
  const tasksInProgress  = scheduleTasks.filter((t) => t.status === 'in_progress').length;
  const tasksCompleted   = scheduleTasks.filter((t) => t.status === 'completed').length;
  const tasksDelayed     = scheduleTasks.filter(
    (t) => t.status !== 'completed' && t.plannedEndDate !== null && t.plannedEndDate < dayStart,
  ).length;
  const tasksDueToday    = scheduleTasks.filter(
    (t) => t.status !== 'completed' && t.plannedEndDate !== null &&
           t.plannedEndDate >= dayStart && t.plannedEndDate < dayEnd,
  ).length;
  const tasksOverdue     = tasksDelayed; // same computation — date-based overdue
  const tasksBlocked     = scheduleTasks.filter((t) => t.status === 'blocked').length;
  const tasksBehindPlan  = scheduleTasks.filter(
    (t) => t.actualProgress !== null && t.plannedProgress !== null &&
           Number(t.actualProgress) < Number(t.plannedProgress) - 10,
  ).length;

  // ── Schedule activity counts (today) ─────────────────────────────────────
  const scheduleUpdatesTotal = scheduleActivities.length;
  const statusChangesToday   = scheduleActivities.filter((a) => a.type === 'status_change').length;
  const progressUpdatesToday = scheduleActivities.filter((a) => a.type === 'progress_update').length;
  const delayBlockNotes      = scheduleActivities.filter(
    (a) => a.type === 'delay_reason' || a.type === 'block_reason',
  ).length;

  // ── Schedule execution detail rows (delayed/blocked first, then behind plan) ──
  const taskDetailRows: string[][] = scheduleTasks
    .filter((t) =>
      t.actualStartDate !== null ||
      t.actualEndDate   !== null ||
      t.delayReason     !== null ||
      t.comments        !== null,
    )
    .sort((a, b) => {
      const pri = (t: typeof a): number => {
        if (t.status === 'delayed' || t.status === 'blocked') return 0;
        if (
          t.actualProgress !== null && t.plannedProgress !== null &&
          Number(t.actualProgress) < Number(t.plannedProgress) - 10
        ) return 1;
        return 2;
      };
      return pri(a) - pri(b);
    })
    .map((t) => [
      `Task: ${t.title}`,
      t.status,
      t.actualProgress  !== null ? String(Math.round(Number(t.actualProgress)))  : '',
      t.plannedProgress !== null ? String(Math.round(Number(t.plannedProgress))) : '',
      fmtDate(t.plannedEndDate),
      fmtDate(t.actualStartDate),
      fmtDate(t.actualEndDate),
      t.delayReason ?? '',
      (t.comments ?? '').slice(0, 120),
    ]);

  const summary = [
    { label: 'Workers On Site',               value: String(workersOnSite) },
    { label: 'Workers Absent',                value: String(workersAbsent) },
    { label: 'Workers Late',                  value: String(workersLate) },
    { label: 'Attendance Rate Today',         value: String(attendanceRateToday) },
    { label: 'Labour Hours Today',            value: fmt(labourHoursToday, 1) },
    { label: 'Overtime Entries Today',        value: String(overtimeEntriesToday) },
    { label: 'Late Workers Today',            value: String(lateWorkersToday) },
    { label: 'Deliveries Received Today',     value: String(deliveriesReceivedCount) },
    { label: 'Deliveries Pending',            value: String(pendingDeliveriesCount) },
    { label: 'Material Usage Transactions',   value: String(materialsCount) },
    { label: 'Low-Stock Items',               value: String(lowStockCount) },
    { label: 'Pending Deliveries For Site',   value: String(pendingDeliveriesForSite) },
    { label: 'Rejected Deliveries For Site',  value: String(rejectedDeliveriesForSite) },
    { label: 'Damaged Deliveries For Site',   value: String(damagedDeliveriesForSite) },
    { label: 'Materials With No Delivery',    value: String(materialsWithNoDeliveryCount) },
    { label: 'Open Instructions',             value: String(openInstructionsCount) },
    { label: 'Critical Instructions',         value: String(criticalInstructionsCount) },
    { label: 'Tasks In Progress',             value: String(tasksInProgress) },
    { label: 'Tasks Completed',               value: String(tasksCompleted) },
    { label: 'Tasks Delayed',                 value: String(tasksDelayed) },
    { label: 'Tasks Due Today',               value: String(tasksDueToday) },
    { label: 'Tasks Overdue',                 value: String(tasksOverdue) },
    { label: 'Tasks Blocked',                 value: String(tasksBlocked) },
    { label: 'Tasks Behind Plan',             value: String(tasksBehindPlan) },
    { label: 'Schedule Updates Today',        value: String(scheduleUpdatesTotal) },
    { label: 'Status Changes Today',          value: String(statusChangesToday) },
    { label: 'Progress Updates Today',        value: String(progressUpdatesToday) },
    { label: 'Delay/Block Notes Today',       value: String(delayBlockNotes) },
  ];

  const rows: string[][] = [
    ['Workers On Site',             String(workersOnSite),           `Late: ${workersLate}, Half-day: ${workersHalfDay}`],
    ['Workers Absent',              String(workersAbsent),           workersExcused > 0 ? `Excused: ${workersExcused}` : ''],
    ['Workers Late',                String(workersLate),             ''],
    ['Attendance Rate Today',       `${attendanceRateToday}%`,       totalMarked > 0 ? `${workersOnSite} of ${totalMarked} marked` : 'No records'],
    ['Labour Hours Today',          fmt(labourHoursToday, 1),        ''],
    ['Overtime Entries Today',      String(overtimeEntriesToday),    overtimeEntriesToday > 0 ? 'Hours worked > 8' : ''],
    ['Late Workers Today',          String(lateWorkersToday),        ''],
    ['Deliveries Received Today',   String(deliveriesReceivedCount), ''],
    ['Deliveries Pending',          String(pendingDeliveriesCount),  'Pending inspection or acceptance'],
    ['Material Usage Transactions', String(materialsCount),                `Total qty consumed: ${fmt(materialsQtyTotal, 3)}`],
    ['Low-Stock Items',             String(lowStockCount),                lowStockCount > 0 ? 'Check inventory' : ''],
    ['Pending Deliveries For Site', String(pendingDeliveriesForSite),     pendingDeliveriesForSite > 0 ? 'Awaiting inspection' : ''],
    ['Rejected Deliveries For Site',String(rejectedDeliveriesForSite),    rejectedDeliveriesForSite > 0 ? 'Last 30 days' : ''],
    ['Damaged Deliveries For Site', String(damagedDeliveriesForSite),     damagedDeliveriesForSite > 0 ? 'Damaged / partial / incorrect, last 30 days' : ''],
    ['Materials With No Delivery',  String(materialsWithNoDeliveryCount), materialsWithNoDeliveryCount > 0 ? 'Low stock — no pending delivery' : ''],
    ['Open Instructions',           String(openInstructionsCount),        ''],
    ['Critical Instructions',       String(criticalInstructionsCount), criticalInstructionsCount > 0 ? 'Requires immediate attention' : ''],
    ['Tasks In Progress',           String(tasksInProgress),         ''],
    ['Tasks Completed',             String(tasksCompleted),          ''],
    ['Tasks Delayed',               String(tasksDelayed),            tasksDelayed > 0 ? 'Past planned end date' : ''],
    ['Tasks Due Today',             String(tasksDueToday),           tasksDueToday > 0 ? 'Due by end of day' : ''],
    ['Tasks Overdue',               String(tasksOverdue),            tasksOverdue > 0 ? 'Past planned end date' : ''],
    ['Tasks Blocked',               String(tasksBlocked),            tasksBlocked > 0 ? 'Investigate blockers' : ''],
    ['Tasks Behind Plan',           String(tasksBehindPlan),         tasksBehindPlan > 0 ? 'Actual progress 10+ points below planned' : ''],
  ];

  if (taskDetailRows.length > 0) rows.push(...taskDetailRows);

  const activityDetailRows = scheduleActivities.map((a) => [
    `Activity: ${a.type}`,
    a.task.title,
    `${a.user.firstName} ${a.user.lastName}`,
    a.createdAt.toISOString().slice(11, 16),
    (a.newValue ?? '').slice(0, 80),
  ]);
  if (activityDetailRows.length > 0) rows.push(...activityDetailRows);

  const usageDetailRows = usageTransactions.map((tx) => [
    `Usage: ${tx.inventory.materialName}`,
    `${Math.abs(Number(tx.quantity))} ${tx.unitOfMeasure}`,
    tx.usageReason ?? '',
    tx.workArea    ?? '',
    tx.performedBy ? `${tx.performedBy.firstName} ${tx.performedBy.lastName}` : '',
    tx.note        ?? '',
  ]);
  if (usageDetailRows.length > 0) rows.push(...usageDetailRows);

  return {
    title:       'Daily Site Report',
    subtitle:    `Site activity snapshot for ${startDate}`,
    generatedAt: new Date().toISOString(),
    filters:     { 'Project ID': projectId, 'Site ID': siteId, 'Date': startDate },
    summary,
    columns: ['Metric', 'Value', 'Notes'],
    rows,
  };
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

export async function generateReport(
  type: ReportType,
  actor: RequestUser,
  filters: ReportFilters,
  ctx: ReportRequestContext = {},
): Promise<ReportData> {
  // 1. Role gate  2. finance flag (financial reports)  3. project / site scope
  assertReportAccess(type, actor);
  await assertFinancialReportAccess(type, actor, ctx);

  // Required-parameter validation runs on the caller's raw filters (422 before scope).
  if (type === 'daily-site-report') assertDailySiteReportParams(filters);

  const scope = await resolveReadScope(actor, {
    projectId: filters.projectId,
    siteId:    filters.siteId,
  });
  const f = scopedFilters(filters, scope);

  switch (type) {
    case 'labour':         return labourReport(actor, f, scope);
    case 'budget':         return budgetReport(actor, f, scope);
    case 'invoices':       return invoiceReport(actor, f, scope);
    case 'deliveries':     return deliveryReport(actor, f, scope);
    case 'contractors':    return contractorReport(actor, f, scope);
    case 'consultants':    return consultantReport(actor, f, scope);
    case 'project-health':      return projectHealthReport(actor, f, scope);
    case 'daily-site-report':  return dailySiteReport(actor, f, scope);
    default:
      throw new NotFoundError('Report type');
  }
}

export function isValidReportType(type: string): type is ReportType {
  return [
    'labour', 'budget', 'invoices', 'deliveries',
    'contractors', 'consultants', 'project-health', 'daily-site-report',
  ].includes(type);
}
