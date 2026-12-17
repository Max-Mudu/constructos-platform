/**
 * Verification harness for AI drafting of daily site reports. It sends the
 * fictitious notes in fixtures.ts through exactly the production path
 * (minimiseForAi with the fixture's fictitious company records, the
 * health-notes safeguard, AnthropicReportExtractor with the production request,
 * and the names put back into the draft) and records, per fixture: latency, tokens,
 * estimated cost, stop reason, server-side fallback, whether a valid draft
 * came back, the numbers flagged as not found in the notes, and the fixture's
 * checks. It writes a JSON and a Markdown report to a folder outside the
 * repository. It uses no database and reads no settings of the API.
 *
 * It calls the Claude API and is billed: run it only when the owner has
 * decided to (docs/AI-ACTIVATION.md, "Verification run").
 *
 *   cd packages/api
 *   npx tsx tools/ai-verify/run.ts --max-spend-usd 2 --out <folder outside the repository>
 *     [--model claude-sonnet-5-5] [--only id1,id2] [--sensitive-fields disabled|enabled] [--dry-run]
 *
 * Credentials: the SDK's own chain (`ant auth login`, or ANTHROPIC_API_KEY in
 * the environment). The harness never reads, prints or stores a credential.
 *
 * Spend: before each fixture it adds that fixture's most possible cost
 * (AnthropicReportExtractor.maxCostUsd) to the estimated spend so far, and it
 * stops instead of going past --max-spend-usd. SDK retries are off, so each
 * fixture is one request. --dry-run sends nothing and prints the plan.
 *
 * Exit codes: 0 every fixture ran and every check passed; 1 a fixture failed
 * or a check did not pass (see the report); 2 invalid arguments; 3 stopped
 * before passing --max-spend-usd, or the provider was unavailable or paused.
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import {
  AnthropicMessagesClient, AnthropicReportExtractor, DEFAULT_EXTRACTION_MODEL, requestPromptChars,
  supportsServerSideFallback,
} from '../../src/services/daily-report/extractor/anthropic';
import {
  RemovedCounts, extractionInputFrom, healthTermsBlockingAi, minimiseForAi,
} from '../../src/services/daily-report/extractor/pre-send';
import { NO_RECORDS, PLACEHOLDER } from '../../src/services/daily-report/extractor/pseudonymise';
import { roundUsd, upperBoundCostUsd } from '../../src/services/daily-report/extractor/cost';
import { ExtractionError, ExtractionResult } from '../../src/services/daily-report/extractor/types';
import { FIXTURES, VerifyFixture } from './fixtures';

export interface VerifyIo {
  out(line: string): void;
  err(line: string): void;
}

export interface VerifyDeps {
  /** Injected Messages client (tests). Default: the SDK client with its own credential chain. */
  client?: AnthropicMessagesClient;
  /** The repository root: --out must be outside it. */
  repoRoot?: string;
  now?: () => Date;
}

type Outcome = 'drafted' | 'refused_health_notes' | 'failed' | 'not_run_spend_limit' | 'not_run_stopped' | 'dry_run';

export interface FixtureRecord {
  id:                 string;
  title:              string;
  outcome:            Outcome;
  healthTerms:        string[];
  /** Items taken out of the notes before sending, by kind (counts only). */
  removed:            RemovedCounts;
  /** Placeholders the draft still held after the names were put back (written differently by the model). */
  placeholdersLeft:   number;
  maxCostUsd:         number;
  requestedModel:     string;
  answeringModel:     string | null;
  promptVersion:      string | null;
  latencyMs:          number | null;
  stopReason:         string | null;
  requestId:          string | null;
  inputTokens:        number;
  outputTokens:       number;
  cacheReadTokens:    number;
  cacheWriteTokens:   number;
  attempts:           number;
  fallbackUsed:       boolean;
  inferenceGeo:       string | null;
  estimatedCostUsd:   number;
  costBasis:          string | null;
  validDraft:         boolean;
  errorCode:          string | null;
  providerLog:        Array<Record<string, unknown>>;
  unsupportedNumbers: Array<{ path: string; value: number }>;
  checks:             Array<{ name: string; passed: boolean }>;
  draft:              unknown;
}

interface Args {
  maxSpendUsd:     number;
  out:             string | null;
  model:           string;
  only:            string[] | null;
  sensitiveFields: boolean;
  dryRun:          boolean;
}

const USAGE =
  'Usage: tsx tools/ai-verify/run.ts --max-spend-usd <amount> --out <folder outside the repository> ' +
  '[--model <id>] [--only <id,id>] [--sensitive-fields disabled|enabled] [--dry-run]';

function parseArgs(argv: string[]): Args | string {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (!['--max-spend-usd', '--out', '--model', '--only', '--sensitive-fields'].includes(arg)) return `Unknown argument: ${arg}`;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return `${arg} needs a value`;
    values.set(arg, value);
    i += 1;
  }
  const spend = values.get('--max-spend-usd');
  if (spend === undefined) return '--max-spend-usd is required';
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(spend) || Number(spend) <= 0) return '--max-spend-usd must be an amount in USD, such as 2 or 2.50';
  const sensitive = values.get('--sensitive-fields') ?? 'disabled';
  if (sensitive !== 'disabled' && sensitive !== 'enabled') return '--sensitive-fields must be disabled or enabled';
  const model = values.get('--model') ?? DEFAULT_EXTRACTION_MODEL;
  if (!/^[a-z0-9][a-z0-9.-]{1,63}$/.test(model)) return '--model must be a model id such as claude-sonnet-5-5';
  const only = values.get('--only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  if (only) {
    const unknown = only.filter((id) => !FIXTURES.some((f) => f.id === id));
    if (unknown.length > 0) return `Unknown fixture: ${unknown.join(', ')}`;
  }
  const out = values.get('--out') ?? null;
  if (!dryRun && out === null) return '--out is required (a folder outside the repository)';
  return { maxSpendUsd: Number(spend), out, model, only, sensitiveFields: sensitive === 'enabled', dryRun };
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const usd = (n: number, digits = 4) => `$${n.toFixed(digits)}`;

/** Output tokens of a typical draft, for the dry run's estimate only. */
const TYPICAL_OUTPUT_TOKENS = 1500;

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function emptyRecord(f: VerifyFixture, model: string): FixtureRecord {
  return {
    id: f.id, title: f.title, outcome: 'not_run_stopped', healthTerms: [],
    removed: { names: 0, email: 0, phone: 0, pin: 0, idNumber: 0, account: 0, paymentRef: 0 }, placeholdersLeft: 0,
    maxCostUsd: 0, requestedModel: model, answeringModel: null, promptVersion: null, latencyMs: null, stopReason: null,
    requestId: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, attempts: 0,
    fallbackUsed: false, inferenceGeo: null, estimatedCostUsd: 0, costBasis: null, validDraft: false, errorCode: null,
    providerLog: [], unsupportedNumbers: [], checks: [], draft: null,
  };
}

function applyUsage(rec: FixtureRecord, usage: ExtractionResult['usage'] | undefined): void {
  if (!usage) return;
  rec.latencyMs = usage.latencyMs;
  rec.stopReason = usage.stopReason;
  rec.requestId = usage.requestId;
  const attempts = usage.attempts ?? [];
  rec.attempts = attempts.length;
  rec.inputTokens = attempts.length ? attempts.reduce((s, a) => s + a.inputTokens, 0) : usage.inputTokens;
  rec.outputTokens = attempts.length ? attempts.reduce((s, a) => s + a.outputTokens, 0) : usage.outputTokens;
  rec.cacheReadTokens = attempts.length ? attempts.reduce((s, a) => s + a.cacheReadInputTokens, 0) : usage.cacheReadInputTokens;
  rec.cacheWriteTokens = attempts.length
    ? attempts.reduce((s, a) => s + a.cacheCreation5mInputTokens + a.cacheCreation1hInputTokens, 0)
    : usage.cacheCreationInputTokens;
  rec.fallbackUsed = usage.fallbackUsed ?? false;
  rec.inferenceGeo = usage.inferenceGeo ?? null;
  rec.estimatedCostUsd = usage.estimatedCostUsd ?? 0;
  rec.costBasis = usage.costBasis ?? null;
}

export async function runAiVerify(argv: string[], io: VerifyIo, deps: VerifyDeps = {}): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    io.err(args);
    io.err(USAGE);
    return 2;
  }
  const repoRoot = deps.repoRoot ?? path.resolve(__dirname, '../../../..');
  const outDir = args.out === null ? null : path.resolve(args.out);
  if (outDir !== null && isInside(outDir, repoRoot)) {
    io.err('--out must be a folder outside the repository: the report holds model output.');
    return 2;
  }
  const now = deps.now ?? (() => new Date());

  let providerLog: Array<Record<string, unknown>> = [];
  const extractor = new AnthropicReportExtractor({
    // The SDK's own chain when no client is injected: `ant auth login` or ANTHROPIC_API_KEY.
    ...(deps.client ? { client: deps.client } : { credentials: 'sdk-default' as const }),
    model: args.model,
    // Refusal fallback only for models that support it (never claude-haiku-5-5).
    serverSideFallback: supportsServerSideFallback(args.model),
    // One request per fixture, so the spend check before it holds.
    maxRetries: 0,
    // Metadata only (codes, status, request id, class names), as the API logs it.
    logger: (event, meta) => { providerLog.push({ event, ...meta }); },
  });

  const fixtures = args.only ? FIXTURES.filter((f) => args.only!.includes(f.id)) : FIXTURES;
  io.out(`AI drafting verification: ${fixtures.length} fixtures, model ${args.model}, ` +
    `sensitive data fields ${args.sensitiveFields ? 'enabled' : 'disabled'}, spend limit ${usd(args.maxSpendUsd, 2)}.`);

  const records: FixtureRecord[] = [];
  let spent = 0;
  let plannedMax = 0;
  let plannedTypical = 0;
  let stopped: string | null = null;

  for (const f of fixtures) {
    const rec = emptyRecord(f, args.model);
    records.push(rec);
    if (stopped) continue;

    const prepared = minimiseForAi(
      { rawInput: f.notes, reportDate: f.report.reportDate, timezone: f.report.timezone },
      { ...NO_RECORDS, ...f.records },
    );
    rec.removed = prepared.removed;
    rec.healthTerms = healthTermsBlockingAi(prepared.payload.notes, [f.report.projectName, f.report.siteName], args.sensitiveFields);
    const input = extractionInputFrom(prepared.payload, args.sensitiveFields);
    rec.maxCostUsd = extractor.maxCostUsd(input);

    if (rec.healthTerms.length > 0) {
      rec.outcome = 'refused_health_notes';
      io.out(`- ${f.id}: not sent (health or injury words: ${rec.healthTerms.join(', ')})`);
      continue;
    }
    if (args.dryRun) {
      rec.outcome = 'dry_run';
      plannedMax = roundUsd(plannedMax + rec.maxCostUsd);
      const typical = upperBoundCostUsd(
        args.model, requestPromptChars(extractor.buildRequest(input.rawInput, input.context, args.sensitiveFields)), TYPICAL_OUTPUT_TOKENS,
      );
      plannedTypical = roundUsd(plannedTypical + typical);
      io.out(`- ${f.id}: would send ${prepared.payload.notes.length} characters of notes; most possible cost ${usd(rec.maxCostUsd)}, ` +
        `about ${usd(typical)} for a ${TYPICAL_OUTPUT_TOKENS}-token draft`);
      continue;
    }
    if (roundUsd(spent + rec.maxCostUsd) > args.maxSpendUsd) {
      rec.outcome = 'not_run_spend_limit';
      stopped = `Stopped before ${f.id}: its most possible cost (${usd(rec.maxCostUsd)}) would take the spend past ` +
        `${usd(args.maxSpendUsd, 2)} (estimated so far ${usd(spent)}).`;
      io.out(stopped);
      continue;
    }
    providerLog = [];
    try {
      const result = await extractor.extract(input);
      // As in production: the names go back in before the draft is read.
      const draft = prepared.restore(result.draft);
      applyUsage(rec, result.usage);
      rec.outcome = 'drafted';
      rec.validDraft = true;
      rec.answeringModel = result.model;
      rec.promptVersion = result.promptVersion;
      rec.unsupportedNumbers = result.unsupportedNumbers;
      rec.draft = draft;
      rec.placeholdersLeft = (JSON.stringify(draft).match(PLACEHOLDER) ?? []).length;
      rec.checks = f.checks.map((c) => {
        let passed = false;
        try { passed = c.pass(draft); } catch { passed = false; }
        return { name: c.name, passed };
      });
    } catch (err) {
      rec.outcome = 'failed';
      rec.errorCode = err instanceof ExtractionError ? err.code : 'UNEXPECTED';
      if (err instanceof ExtractionError) applyUsage(rec, err.usage);
    }
    rec.providerLog = providerLog;
    spent = roundUsd(spent + rec.estimatedCostUsd);
    const passed = rec.checks.filter((c) => c.passed).length;
    io.out(`- ${f.id}: ${rec.outcome}${rec.errorCode ? ` (${rec.errorCode})` : ''}` +
      `${rec.outcome === 'drafted' ? `, checks ${passed}/${rec.checks.length}` : ''}` +
      `${rec.latencyMs !== null ? `, ${rec.latencyMs} ms` : ''}, ${usd(rec.estimatedCostUsd)}`);
    if (rec.errorCode === 'AI_UNAVAILABLE' || rec.errorCode === 'AI_PAUSED') {
      stopped = rec.errorCode === 'AI_PAUSED'
        ? 'Stopped: the provider reported a spend limit.'
        : 'Stopped: the provider could not be reached or refused the credentials (sign in with `ant auth login`, or set ANTHROPIC_API_KEY).';
      io.out(stopped);
    }
  }

  if (args.dryRun) {
    const sent = records.filter((r) => r.outcome === 'dry_run');
    io.out(`Dry run: nothing was sent. ${sent.length} fixtures would be sent: about ${usd(plannedTypical)} in all if each draft ` +
      `is about ${TYPICAL_OUTPUT_TOKENS} output tokens (prompt counted at its most); at most ${usd(plannedMax)} in all, and at most ` +
      `${usd(Math.max(0, ...sent.map((r) => r.maxCostUsd)))} for one fixture. The run stops before a fixture whose most possible ` +
      `cost would take the estimated spend past ${usd(args.maxSpendUsd, 2)}.`);
    return 0;
  }

  const drafted = records.filter((r) => r.outcome === 'drafted');
  const latencies = drafted.map((r) => r.latencyMs ?? 0);
  const checksRun = drafted.flatMap((r) => r.checks);
  const summary = {
    generatedAt: now().toISOString(),
    model: args.model,
    sensitiveDataFields: args.sensitiveFields ? 'enabled' : 'disabled',
    maxSpendUsd: args.maxSpendUsd,
    estimatedSpendUsd: spent,
    fixtures: records.length,
    drafted: drafted.length,
    refusedHealthNotes: records.filter((r) => r.outcome === 'refused_health_notes').length,
    failed: records.filter((r) => r.outcome === 'failed').length,
    notRun: records.filter((r) => r.outcome.startsWith('not_run')).length,
    checksPassed: checksRun.filter((c) => c.passed).length,
    checksRun: checksRun.length,
    fallbackUsed: records.filter((r) => r.fallbackUsed).length,
    namesReplaced: records.reduce((s, r) => s + r.removed.names, 0),
    placeholdersLeftInDrafts: drafted.reduce((s, r) => s + r.placeholdersLeft, 0),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), max: latencies.length ? Math.max(...latencies) : null },
    averagePerDraft: drafted.length === 0 ? null : {
      inputTokens: Math.round(drafted.reduce((s, r) => s + r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens, 0) / drafted.length),
      outputTokens: Math.round(drafted.reduce((s, r) => s + r.outputTokens, 0) / drafted.length),
      estimatedCostUsd: roundUsd(drafted.reduce((s, r) => s + r.estimatedCostUsd, 0) / drafted.length),
    },
    stopped,
  };

  const stamp = summary.generatedAt.replace(/[:.]/g, '-');
  mkdirSync(outDir!, { recursive: true });
  const jsonPath = path.join(outDir!, `ai-verify-${stamp}.json`);
  const mdPath = path.join(outDir!, `ai-verify-${stamp}.md`);
  writeFileSync(jsonPath, `${JSON.stringify({ summary, fixtures: records }, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(mdPath, markdown(summary, records), { flag: 'wx' });
  io.out(`Drafted ${summary.drafted}/${summary.fixtures}, failed ${summary.failed}, refused (health notes) ` +
    `${summary.refusedHealthNotes}, not run ${summary.notRun}; checks ${summary.checksPassed}/${summary.checksRun}; ` +
    `estimated spend ${usd(spent)}.`);
  io.out(`Report: ${jsonPath}`);
  io.out(`Report: ${mdPath}`);
  if (stopped) return 3;
  return summary.failed > 0 || summary.checksPassed < summary.checksRun ? 1 : 0;
}

function markdown(summary: Record<string, unknown> & { averagePerDraft: unknown; latencyMs: Record<string, number | null> }, records: FixtureRecord[]): string {
  const lines = [
    '# AI drafting verification',
    '',
    `Generated ${summary['generatedAt']} with ${summary['model']}; sensitive data fields ${summary['sensitiveDataFields']}.`,
    `Estimated spend ${usd(summary['estimatedSpendUsd'] as number)} of a ${usd(summary['maxSpendUsd'] as number, 2)} limit. ` +
      'Estimates from the reported token usage; the Claude Console shows what was billed.',
    '',
    `Drafted ${summary['drafted']} of ${summary['fixtures']}; failed ${summary['failed']}; refused before sending (health notes) ` +
      `${summary['refusedHealthNotes']}; not run ${summary['notRun']}. Checks passed ${summary['checksPassed']} of ${summary['checksRun']}. ` +
      `Server-side fallback used ${summary['fallbackUsed']} times.`,
    `Names replaced with placeholders before sending: ${summary['namesReplaced']}; placeholders still in drafts after the names were put back: ${summary['placeholdersLeftInDrafts']}.`,
    `Latency p50 ${summary.latencyMs['p50'] ?? '-'} ms, p95 ${summary.latencyMs['p95'] ?? '-'} ms, max ${summary.latencyMs['max'] ?? '-'} ms.`,
    ...(summary['stopped'] ? ['', `**${summary['stopped']}**`] : []),
    '',
    '| Fixture | Outcome | Model | Latency (ms) | Input / output tokens | Stop reason | Fallback | Cost (USD) | Numbers not in notes | Checks |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...records.map((r) => `| ${r.id} | ${r.outcome}${r.errorCode ? ` ${r.errorCode}` : ''} | ${r.answeringModel ?? '-'} | ` +
      `${r.latencyMs ?? '-'} | ${r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens} / ${r.outputTokens} | ${r.stopReason ?? '-'} | ` +
      `${r.fallbackUsed ? 'yes' : 'no'} | ${r.estimatedCostUsd.toFixed(4)} | ${r.unsupportedNumbers.length} | ` +
      `${r.checks.length ? `${r.checks.filter((c) => c.passed).length}/${r.checks.length}` : '-'} |`),
    '',
    '## Checks not passed',
    '',
    ...records.flatMap((r) => r.checks.filter((c) => !c.passed).map((c) => `- ${r.id}: ${c.name}`)),
    '',
  ];
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  const io: VerifyIo = { out: (l) => console.log(l), err: (l) => console.error(l) };
  runAiVerify(process.argv.slice(2), io)
    .catch((err: unknown) => {
      console.error(`Failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      return 1;
    })
    .then((code) => { process.exitCode = code; });
}
