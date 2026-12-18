/**
 * Operator report of AI drafting usage for one UTC month: for each company and
 * in total, the drafting attempts, their outcomes, tokens and estimated cost,
 * then the monthly budget and the alerts already sent. Read-only. It prints
 * company slugs and ids, counts and amounts only: never notes, drafts, model
 * output, names of people or e-mail addresses.
 *
 *   node dist/scripts/ai-usage-report.js [--month YYYY-MM]
 *
 * In production (docs/AI-ACTIVATION.md):
 *   docker exec constructos-api node dist/scripts/ai-usage-report.js --month 2026-12
 *
 * The month defaults to the current UTC month. Costs are estimates from the
 * token usage the provider reported (services/daily-report/extractor/cost.ts);
 * the Claude Console shows what was billed.
 *
 * Exit codes: 0 printed; 1 failed; 2 invalid arguments.
 */
import 'dotenv/config';
import { prisma } from '../utils/prisma';
import { env } from '../utils/env';
import { CliIo, describeDatabase } from './create-first-company';
import {
  AI_ALERT_AUDIT_ENTITY, AI_EXTRACTION_AUDIT_ENTITY, AI_EXTRACTION_RESULT_AUDIT_ENTITY,
} from '../services/daily-report/ai-drafting';
import { roundUsd } from '../services/daily-report/extractor/cost';

const USAGE = 'Usage: ai-usage-report [--month YYYY-MM]';

interface CompanyUsage {
  attempts:      number;
  succeeded:     number;
  discarded:     number;
  failed:        number;
  inputTokens:   number;
  outputTokens:  number;
  fallbackUsed:  number;
  upperBound:    number;
  costUsd:       number;
}

const emptyUsage = (): CompanyUsage => ({
  attempts: 0, succeeded: 0, discarded: 0, failed: 0, inputTokens: 0, outputTokens: 0, fallbackUsed: 0, upperBound: 0, costUsd: 0,
});

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Tokens of one result row: every billed attempt when listed, else the top-level usage. */
function tokensOf(changes: Record<string, unknown>): { input: number; output: number } {
  const attempts = Array.isArray(changes['attempts']) ? (changes['attempts'] as unknown[]).map(obj) : [];
  const parts = attempts.length > 0 ? attempts : [obj(changes['usage'])];
  let input = 0;
  let output = 0;
  for (const p of parts) {
    input += num(p['inputTokens']) + num(p['cacheReadInputTokens']) + num(p['cacheCreationInputTokens'])
      + num(p['cacheCreation5mInputTokens']) + num(p['cacheCreation1hInputTokens']);
    output += num(p['outputTokens']);
  }
  return { input, output };
}

function parseArgs(argv: string[]): { month: string | null } | null {
  let month: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--month' && i + 1 < argv.length) { month = argv[i + 1]!; i += 1; continue; }
    if (argv[i]!.startsWith('--month=')) { month = argv[i]!.slice('--month='.length); continue; }
    return null;
  }
  if (month !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  return { month };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export async function runAiUsageReport(argv: string[], io: CliIo, now: Date = new Date()): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    io.err(USAGE);
    return 2;
  }
  const month = args.month ?? now.toISOString().slice(0, 7);
  const [year, mon] = month.split('-').map(Number) as [number, number];
  const from = new Date(Date.UTC(year, mon - 1, 1));
  const to = new Date(Date.UTC(year, mon, 1));

  const rows = await prisma.auditLog.findMany({
    where: {
      entityType: { in: [AI_EXTRACTION_AUDIT_ENTITY, AI_EXTRACTION_RESULT_AUDIT_ENTITY] },
      createdAt: { gte: from, lt: to },
    },
    select: { companyId: true, entityType: true, changesAfter: true },
  });

  const perCompany = new Map<string, CompanyUsage>();
  const failures = new Map<string, number>();
  // AI-a: where each answered attempt ran.
  const geos = new Map<string, number>();
  for (const row of rows) {
    const key = row.companyId ?? '(none)';
    const u = perCompany.get(key) ?? emptyUsage();
    perCompany.set(key, u);
    if (row.entityType === AI_EXTRACTION_AUDIT_ENTITY) {
      u.attempts += 1;
      continue;
    }
    const changes = obj(row.changesAfter);
    const status = changes['status'];
    if (status === 'succeeded') u.succeeded += 1;
    else if (status === 'discarded') u.discarded += 1;
    else if (status === 'failed') {
      u.failed += 1;
      const code = typeof changes['errorCode'] === 'string' ? changes['errorCode'] : 'unknown';
      failures.set(code, (failures.get(code) ?? 0) + 1);
    }
    const t = tokensOf(changes);
    u.inputTokens += t.input;
    u.outputTokens += t.output;
    if (obj(changes['usage'])['fallbackUsed'] === true) u.fallbackUsed += 1;
    if (changes['costBasis'] === 'upper_bound') u.upperBound += 1;
    u.costUsd += num(changes['estimatedCostUsd']);
    // Only a row with an answer has a geography (not a timeout or a refusal before sending).
    if (changes['costBasis'] === 'reported') {
      const geo = typeof changes['inferenceGeo'] === 'string' ? changes['inferenceGeo'].slice(0, 20) : 'not reported';
      geos.set(geo, (geos.get(geo) ?? 0) + 1);
    }
  }

  const companyIds = [...perCompany.keys()].filter((id) => id !== '(none)');
  const companies = await prisma.company.findMany({ where: { id: { in: companyIds } }, select: { id: true, slug: true } });
  const slugOf = new Map(companies.map((c) => [c.id, c.slug]));

  const database = describeDatabase(env.DATABASE_URL) ?? 'unknown';
  io.out(`AI drafting usage for ${month} (UTC: ${from.toISOString()} to ${to.toISOString()}). Database: ${database}`);
  io.out(['company', 'company id', 'attempts', 'succeeded', 'failed', 'discarded', 'input tokens', 'output tokens',
    'fallback used', 'timeouts (max cost counted)', 'estimated cost (USD)'].join('\t'));
  const total = emptyUsage();
  const sorted = [...perCompany.entries()].sort((a, b) => b[1].costUsd - a[1].costUsd || b[1].attempts - a[1].attempts);
  for (const [id, u] of sorted) {
    io.out([slugOf.get(id) ?? '-', id, u.attempts, u.succeeded, u.failed, u.discarded, u.inputTokens, u.outputTokens,
      u.fallbackUsed, u.upperBound, roundUsd(u.costUsd).toFixed(4)].join('\t'));
    for (const k of Object.keys(total) as Array<keyof CompanyUsage>) total[k] += u[k];
  }
  io.out(['TOTAL', '', total.attempts, total.succeeded, total.failed, total.discarded, total.inputTokens, total.outputTokens,
    total.fallbackUsed, total.upperBound, roundUsd(total.costUsd).toFixed(4)].join('\t'));
  io.out(`${perCompany.size} ${perCompany.size === 1 ? 'company' : 'companies'}, ${total.attempts} attempts.`);

  if (failures.size > 0) {
    io.out(`Failures by code: ${[...failures.entries()].sort().map(([c, n]) => `${c} ${n}`).join(', ')}`);
  }
  if (geos.size > 0) {
    const notUs = [...geos.entries()].reduce((n, [geo, count]) => (geo === 'us' ? n : n + count), 0);
    io.out(`Inference geography of answered attempts: ${[...geos.entries()].sort().map(([g, n]) => `${g} ${n}`).join(', ')}.`
      + (notUs > 0 ? ` ${notUs} not reported as "us": AI-a allows "us" only.` : ''));
  }

  const budget = env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD;
  io.out(budget === null
    ? 'Monthly budget: not set (DAILY_REPORT_AI_MONTHLY_BUDGET_USD); AI drafting is unavailable with the anthropic provider.'
    : `Monthly budget: ${usd(budget)}; estimated spend ${usd(roundUsd(total.costUsd))} ` +
      `(${Math.round((roundUsd(total.costUsd) / budget) * 1000) / 10}%).`);

  const alerts = await prisma.auditLog.findMany({
    where: {
      companyId: null, entityType: AI_ALERT_AUDIT_ENTITY,
      OR: [{ entityId: { startsWith: `${month}:` } }, { entityId: { startsWith: `provider-paused:${month}-` } }],
    },
    select: { entityId: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  io.out(alerts.length === 0
    ? 'Alerts this month: none.'
    : `Alerts this month: ${alerts.map((a) => {
      const id = a.entityId ?? '';
      const what = id.startsWith('provider-paused:') ? 'provider spend limit' : `${id.split(':')[1]}% of budget`;
      return `${what} (${a.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
    }).join(', ')}.`);
  io.out('Estimates from reported token usage; the Claude Console shows what was billed.');
  return 0;
}

if (require.main === module) {
  const io: CliIo = { out: (l) => console.log(l), err: (l) => console.error(l) };
  runAiUsageReport(process.argv.slice(2), io)
    .catch((err: unknown) => {
      // The message only: an error object can carry connection details.
      console.error(`Failed: ${err instanceof Error ? err.message.split('\n')[0] : 'unknown error'}`);
      return 1;
    })
    .then(async (code) => {
      await prisma.$disconnect();
      process.exit(code);
    });
}
