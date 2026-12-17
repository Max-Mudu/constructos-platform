/**
 * Whether AI drafting is offered to a company, and the platform-wide spend
 * controls around it.
 *
 *  - Availability (aiDraftingStatus): the provider setting, its configuration
 *    (API key and monthly budget for 'anthropic'), the company allowlist, and
 *    two pauses that apply to every company: the provider reported a spend
 *    limit (a 15-minute pause in this process, then the next request tries
 *    again), or the estimated spend of the current UTC month reached
 *    DAILY_REPORT_AI_MONTHLY_BUDGET_USD.
 *  - Spend: each attempt's estimated cost is written on its result audit row
 *    (companyId set, never shown to customers); the month's total is their sum.
 *  - Alerts: at 50, 80 and 100 % of the budget, and when the provider reports
 *    a spend limit, one log line and one e-mail to DAILY_REPORT_AI_ALERT_EMAIL.
 *    Each alert is claimed by an audit row (companyId null) under an advisory
 *    lock before it is sent, so it goes out at most once per month (per day
 *    for the provider pause), across restarts and API instances.
 *
 * Customers see only { available, reason }: never a budget, a spend or
 * another company's usage. Day and month boundaries are UTC.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../utils/prisma';
import { anthropicApiKeyConfigured, env } from '../../utils/env';
import { emailService } from '../email.service';
import { roundUsd } from './extractor/cost';

/** One row per extraction attempt, written before the model call; the caps count these. */
export const AI_EXTRACTION_AUDIT_ENTITY = 'daily_report_ai_extraction';
/** Outcome of each attempt (status, usage, estimated cost). Not counted towards the caps. */
export const AI_EXTRACTION_RESULT_AUDIT_ENTITY = 'daily_report_ai_extraction_result';
/** One row per check of the text to send (preview); counted for the preview limits only. */
export const AI_PREVIEW_AUDIT_ENTITY = 'daily_report_ai_preview';
/** Platform alert claims (companyId null): entityId "YYYY-MM:<percent>" or "provider-paused:YYYY-MM-DD". */
export const AI_ALERT_AUDIT_ENTITY = 'daily_report_ai_alert';

export const BUDGET_ALERT_PERCENTS = [50, 80, 100] as const;
/** How long this process stops sending requests after the provider reports a spend limit. */
export const PROVIDER_PAUSE_MS = 15 * 60_000;
/** How long the month's spend is cached for availability checks (the extraction itself always re-reads it). */
const SPEND_CACHE_MS = 30_000;

export type AiUnavailableReason = 'disabled' | 'not_configured' | 'company_not_enabled' | 'paused';

export interface AiDraftingStatus {
  available: boolean;
  reason:    AiUnavailableReason | null;
}

export interface AiDraftingConfig {
  provider:         'anthropic' | 'fake' | 'disabled';
  hasApiKey:        boolean;
  monthlyBudgetUsd: number | null;
  /** Lower-case company ids. */
  companyAllowlist: readonly string[];
}

export function currentAiDraftingConfig(): AiDraftingConfig {
  return {
    provider:         env.DAILY_REPORT_AI_PROVIDER,
    hasApiKey:        anthropicApiKeyConfigured(),
    monthlyBudgetUsd: env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD,
    companyAllowlist: env.DAILY_REPORT_AI_COMPANY_ALLOWLIST,
  };
}

/**
 * The reason AI drafting is off for this company by configuration alone, or
 * null. With 'anthropic' every one of key, budget and allowlist entry is
 * needed. 'fake' (development and tests) offers every company unless an
 * allowlist is set.
 */
export function configUnavailableReason(cfg: AiDraftingConfig, companyId: string): AiUnavailableReason | null {
  if (cfg.provider === 'disabled') return 'disabled';
  const listed = cfg.companyAllowlist.includes(companyId.toLowerCase());
  if (cfg.provider === 'anthropic') {
    if (!cfg.hasApiKey || cfg.monthlyBudgetUsd === null) return 'not_configured';
    return listed ? null : 'company_not_enabled';
  }
  return cfg.companyAllowlist.length === 0 || listed ? null : 'company_not_enabled';
}

// ─── UTC periods ─────────────────────────────────────────────────────────────

export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function startOfNextUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function startOfUtcMonth(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function startOfNextUtcMonth(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** "2026-12" */
export function utcMonthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

// ─── Provider pause (this process) ───────────────────────────────────────────

let providerPausedUntil = 0;

export function markProviderPaused(now: number = Date.now()): void {
  providerPausedUntil = now + PROVIDER_PAUSE_MS;
}

export function providerPaused(now: number = Date.now()): boolean {
  return now < providerPausedUntil;
}

// ─── Spend ───────────────────────────────────────────────────────────────────

type Db = Prisma.TransactionClient | typeof prisma;

/** A timestamp literal for the timestamp(3) columns, which hold UTC. */
const utcTimestamp = (d: Date): string => d.toISOString().slice(0, 23).replace('T', ' ');

/** Estimated USD spent on AI drafting since the start of the UTC month, all companies. */
export async function monthToDateSpendUsd(db: Db = prisma, now: Date = new Date()): Promise<number> {
  const rows = await db.$queryRaw<Array<{ total: unknown }>>`
    SELECT COALESCE(SUM(
      CASE WHEN jsonb_typeof("changesAfter"->'estimatedCostUsd') = 'number'
        THEN ("changesAfter"->>'estimatedCostUsd')::numeric ELSE 0 END
    ), 0) AS total
    FROM audit_logs
    WHERE "entityType" = ${AI_EXTRACTION_RESULT_AUDIT_ENTITY}
      AND "createdAt" >= ${utcTimestamp(startOfUtcMonth(now))}::timestamp`;
  const total = Number(String(rows[0]?.total ?? 0));
  return Number.isFinite(total) ? roundUsd(total) : 0;
}

let spendCache: { month: string; at: number; value: number } | null = null;

async function cachedMonthToDateSpendUsd(now: Date = new Date()): Promise<number> {
  const month = utcMonthKey(now);
  if (spendCache && spendCache.month === month && now.getTime() - spendCache.at < SPEND_CACHE_MS) {
    return spendCache.value;
  }
  const value = await monthToDateSpendUsd(prisma, now);
  spendCache = { month, at: now.getTime(), value };
  return value;
}

export function forgetCachedSpend(): void {
  spendCache = null;
}

/** Tests: clear the provider pause and the cached spend. */
export function resetAiDraftingState(): void {
  providerPausedUntil = 0;
  spendCache = null;
}

/** Whole millionths of a dollar, so comparisons are exact. */
const micros = (usd: number): number => Math.round(usd * 1_000_000);

/** True when `spentUsd` is at least `percent` % of the budget. */
export function budgetPercentReached(spentUsd: number, budgetUsd: number, percent: number): boolean {
  return micros(spentUsd) * 100 >= micros(budgetUsd) * percent;
}

export function budgetReached(spentUsd: number, budgetUsd: number | null): boolean {
  return budgetUsd !== null && budgetPercentReached(spentUsd, budgetUsd, 100);
}

// ─── Availability ────────────────────────────────────────────────────────────

const AVAILABLE: AiDraftingStatus = { available: true, reason: null };
const unavailable = (reason: AiUnavailableReason): AiDraftingStatus => ({ available: false, reason });

/**
 * Whether this company can use AI drafting now. The month's spend is read
 * (cached briefly) only when configuration allows the company, so with AI
 * drafting off this makes no database query.
 */
export async function aiDraftingStatus(companyId: string, cfg: AiDraftingConfig = currentAiDraftingConfig()): Promise<AiDraftingStatus> {
  const reason = configUnavailableReason(cfg, companyId);
  if (reason) return unavailable(reason);
  if (providerPaused()) return unavailable('paused');
  if (cfg.monthlyBudgetUsd !== null) {
    try {
      if (budgetReached(await cachedMonthToDateSpendUsd(), cfg.monthlyBudgetUsd)) return unavailable('paused');
    } catch {
      console.warn('[daily-report-ai] spend check failed', { code: 'AI_SPEND_CHECK_FAILED' });
      return unavailable('paused');
    }
  }
  return AVAILABLE;
}

// ─── Alerts ──────────────────────────────────────────────────────────────────

const ALERT_LOCK = 'daily-report-ai-alert';

/**
 * Claims each alert id not claimed before (audit rows, companyId null) under
 * one advisory lock. Returns the ids this call claimed.
 */
async function claimAlerts(ids: string[], details: (id: string) => Record<string, unknown>): Promise<string[]> {
  if (ids.length === 0) return [];
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ALERT_LOCK}::text, 0))`;
    const existing = await tx.auditLog.findMany({
      where:  { companyId: null, entityType: AI_ALERT_AUDIT_ENTITY, entityId: { in: ids } },
      select: { entityId: true },
    });
    const taken = new Set(existing.map((row) => row.entityId));
    const fresh = ids.filter((id) => !taken.has(id));
    for (const id of fresh) {
      await tx.auditLog.create({
        data: {
          companyId:    null,
          action:       'create',
          entityType:   AI_ALERT_AUDIT_ENTITY,
          entityId:     id,
          changesAfter: details(id) as Prisma.InputJsonValue,
        },
      });
    }
    return fresh;
  });
}

async function sendAlertEmail(subject: string, text: string): Promise<void> {
  const to = env.DAILY_REPORT_AI_ALERT_EMAIL;
  if (!to) return;
  try {
    await emailService.sendAiAlertEmail(to, subject, text);
  } catch (err) {
    console.warn('[daily-report-ai] alert e-mail failed', { code: 'AI_ALERT_EMAIL_FAILED', errorName: err instanceof Error ? err.name : typeof err });
  }
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * After an attempt's cost is recorded: claims and sends the budget alerts
 * (50 / 80 / 100 %) the month's spend has newly reached. Returns the percents
 * claimed by this call. Never throws.
 */
export async function checkBudgetAlerts(now: Date = new Date()): Promise<number[]> {
  const budget = env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD;
  if (budget === null) return [];
  try {
    const month = utcMonthKey(now);
    const spent = await monthToDateSpendUsd(prisma, now);
    const reached = BUDGET_ALERT_PERCENTS.filter((p) => budgetPercentReached(spent, budget, p));
    const claimed = await claimAlerts(reached.map((p) => `${month}:${p}`), (id) => ({
      kind: 'budget', month, percent: Number(id.split(':')[1]), budgetUsd: budget, spentUsd: spent,
    }));
    const percents = claimed.map((id) => Number(id.split(':')[1]));
    if (percents.length === 0) return [];
    const top = Math.max(...percents);
    console.warn('[daily-report-ai] budget alert', { month, percent: top, spentUsd: spent, budgetUsd: budget });
    await sendAlertEmail(
      `ConstructOS AI drafting: ${top}% of the monthly budget used`,
      `The estimated AI drafting spend for ${month} (UTC) has reached ${top}% of the monthly budget: ` +
      `${usd(spent)} of ${usd(budget)}.\n\n` +
      (top >= 100
        ? 'AI drafting is now paused for every company until the next UTC month, or until ' +
          'DAILY_REPORT_AI_MONTHLY_BUDGET_USD is raised and the API is redeployed.\n\n'
        : 'At 100% AI drafting pauses for every company until the next UTC month.\n\n') +
      'Per-company figures: run the AI usage report on the server (docs/AI-ACTIVATION.md).',
    );
    return percents;
  } catch {
    console.warn('[daily-report-ai] budget alert check failed', { code: 'AI_ALERT_CHECK_FAILED' });
    return [];
  }
}

/**
 * The provider reported a spend limit: pause requests from this process and
 * alert, at most once per UTC day. Never throws.
 */
export async function reportProviderPaused(now: Date = new Date()): Promise<void> {
  markProviderPaused(now.getTime());
  const day = now.toISOString().slice(0, 10);
  console.warn('[daily-report-ai] provider spend limit reached; AI drafting paused', { code: 'AI_PAUSED', pauseMinutes: PROVIDER_PAUSE_MS / 60_000 });
  try {
    const claimed = await claimAlerts([`provider-paused:${day}`], () => ({ kind: 'provider_paused', day }));
    if (claimed.length === 0) return;
    await sendAlertEmail(
      'ConstructOS AI drafting paused: the AI provider reported a spend limit',
      'The AI provider refused a drafting request because a spend limit of the API account or ' +
      'workspace was reached. AI drafting is paused for every company; the API tries again ' +
      `${PROVIDER_PAUSE_MS / 60_000} minutes after each refusal.\n\n` +
      'Check the spend limits and billing in the Claude Console (docs/AI-ACTIVATION.md).',
    );
  } catch {
    console.warn('[daily-report-ai] provider pause alert failed', { code: 'AI_ALERT_CHECK_FAILED' });
  }
}
