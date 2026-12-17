/**
 * Every pattern that reads the notes for AI drafting takes time in proportion
 * to the length of the text. Each one, and the whole minimisation as the
 * preview runs it, is timed on long adversarial notes (MAX_NOTES_CHARS):
 * repeats of the words the pattern looks for, with mixed spacing and
 * punctuation, then a tail that does not match. Each run must finish within
 * TIME_LIMIT_MS (best of two runs, so a garbage collection pause does not
 * count). The negative controls show the same check fails for patterns whose
 * time grows faster than the text. Pure: no database, no network.
 */
import { performance } from 'node:perf_hooks';
import { HEALTH_PATTERNS, findHealthTerms } from '../src/services/daily-report/extractor/health-terms';
import { MAX_NOTES_CHARS } from '../src/services/daily-report/extractor/limits';
import { healthTermsBlockingAi, minimiseForAi } from '../src/services/daily-report/extractor/pre-send';
import { DELIMITER_LIKE } from '../src/services/daily-report/extractor/prompt';
import { DIGIT_DURATION, MINUTE_PHRASE, durationHoursInText, numbersInText } from '../src/services/daily-report/extractor/provenance';
import { CompanyRecords, PSEUDONYMISE_PATTERNS, pseudonymise } from '../src/services/daily-report/extractor/pseudonymise';
import { REDACTION_PATTERNS, redactForAi } from '../src/services/daily-report/extractor/redact';

const TIME_LIMIT_MS = 50;

const PATTERNS: Array<[string, RegExp]> = [
  ...HEALTH_PATTERNS.map((re, i): [string, RegExp] => [`health ${i}`, re]),
  ...REDACTION_PATTERNS.map((re, i): [string, RegExp] => [`redaction ${i}`, re]),
  ...PSEUDONYMISE_PATTERNS.map((re, i): [string, RegExp] => [`names ${i}`, re]),
  ['delimiters', DELIMITER_LIKE],
  ['digit durations', DIGIT_DURATION],
  ['minute phrases', MINUTE_PHRASE],
];

// Spacing and punctuation between the repeats: runs of spaces, tabs and new
// lines, and the characters the patterns allow between words and digits.
const SEPARATORS = [' ', '  ', ' \t ', '\n', '   ', ' - ', '-', ' / ', '/', '.', '. ', ': ', ', ', '#', '(', ') ', ' '];
const TAILS = ['!', ' zq!', '§x'];

/** The words a pattern looks for, from its source: escapes such as \b and \d are dropped first. */
function wordsOf(re: RegExp): string[] {
  const source = re.source.replace(/\\[a-zA-Z](?:\{[^}]*\})?/g, ' ');
  return [...new Set([...source.matchAll(/[A-Za-z]{2,}/g)].map((m) => m[0]))];
}

/** `unit(i)` repeated until the text is MAX_NOTES_CHARS long, minus room for the tail. */
function fill(unit: (i: number) => string, tail: string): string {
  let out = '';
  for (let i = 0; out.length < MAX_NOTES_CHARS - tail.length; i++) out += unit(i);
  return out.slice(0, MAX_NOTES_CHARS - tail.length) + tail;
}

const sep = (i: number) => SEPARATORS[i % SEPARATORS.length]!;
const tail = (i: number) => TAILS[i % TAILS.length]!;

/** Adversarial notes for one pattern. */
function inputsFor(re: RegExp): string[] {
  const words = wordsOf(re);
  const inputs: string[] = [];
  words.forEach((word, w) => {
    // One word repeated with mixed spacing, after the pattern's first word.
    inputs.push(words[0] + ' ' + fill((i) => word + sep(i + w), tail(w)));
    // The same with one kind of spacing throughout: the longest runs of one separator.
    inputs.push(fill(() => word + sep(w) + sep(w), tail(w + 1)));
  });
  // Every word in turn with mixed spacing.
  if (words.length > 0) inputs.push(fill((i) => words[i % words.length]! + sep(i), tail(0)));
  inputs.push(...GENERIC);
  return inputs;
}

/** Shapes every pattern is tried on: long runs of digits, letters, spaces and the characters around numbers. */
const GENERIC: string[] = [
  fill(() => 'a', '!'),
  fill(() => '1', '!'),
  fill(() => ' ', 'x'),
  fill(() => '\t\n ', 'x'),
  fill((i) => (i % 2 ? '1' : ' '), 'x'),
  fill((i) => (i % 2 ? '1' : '-'), 'x'),
  fill(() => '1.', 'x'),
  fill(() => '1,', 'x'),
  fill(() => 'a.', '!'),
  fill(() => 'a@', '!'),
  fill(() => 'a@b.', '1'),
  fill(() => '+', '1'),
  fill(() => '+1', 'x'),
  fill(() => '+1 (2) ', 'x'),
  fill(() => '0712 ', 'x'),
  fill(() => '254 ', 'x'),
  fill(() => 'A1', '-'),
  fill(() => 'AB12', '-'),
  fill(() => 'ID ', '!'),
  fill(() => 'ID no. ', '!'),
  fill(() => 'a/c ', '!'),
  fill(() => 'ref: ', '!'),
  fill(() => '<', 'x'),
  fill(() => '< / ', 'x'),
  fill(() => '<site ', 'x'),
  fill(() => '[', 'x'),
  fill(() => '[ ', 'x'),
  fill(() => '[Worker ', 'x'),
  fill(() => "O'", 'x'),
  fill(() => 'Baraka ', '!'),
  fill(() => 'no ', '!'),
  fill(() => 'hakuna ', '!'),
  fill(() => 'majeruhi', '!'),
  fill(() => '12 hours ', 'x'),
  fill(() => 'forty five ', 'x'),
];

/** Milliseconds for `run`: run again (up to `tries` runs in all) while over the limit, and keep the best. */
function bestTime(run: () => unknown, tries: number): number {
  let best = Infinity;
  for (let i = 0; i < tries && best >= TIME_LIMIT_MS; i++) {
    const start = performance.now();
    run();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Milliseconds to find every match of `re` in `text`, best of two runs. */
function matchTime(re: RegExp, text: string): number {
  return bestTime(() => {
    const copy = new RegExp(re.source, re.flags);
    if (copy.global) {
      for (const _ of text.matchAll(copy)) { /* every match */ }
    } else {
      copy.test(text);
    }
  }, 2);
}

/** Milliseconds for `run`, best of three runs. */
const runTime = (run: () => unknown) => bestTime(run, 3);

describe('every pattern takes time in proportion to the length of the notes', () => {
  it('the inputs are as long as the longest notes', () => {
    expect(GENERIC.every((text) => text.length === MAX_NOTES_CHARS)).toBe(true);
    expect(PATTERNS.length).toBeGreaterThan(60);
  });

  it.each(PATTERNS)('%s', (_name, re) => {
    const slow: Array<{ input: string; ms: number }> = [];
    for (const input of inputsFor(re)) {
      const ms = matchTime(re, input);
      if (ms >= TIME_LIMIT_MS) slow.push({ input: `${input.slice(0, 40)}…`, ms: Math.round(ms) });
    }
    expect(slow).toEqual([]);
  });
});

describe('the whole minimisation, as the preview runs it', () => {
  // The records of a large company (300 workers, 100 team members, 50
  // contractors, 50 suppliers), with names that share words, and notes made
  // of those names.
  const firstNames = Array.from({ length: 300 }, (_, i) => `Baraka${i.toString(36)}`);
  const records: CompanyRecords = {
    workers: firstNames.map((first, i) => `${first} Otieno ${i % 7 === 0 ? 'Wa Kamau' : ''}`.trim()),
    people: firstNames.slice(0, 100).map((first) => `Mr. ${first} Wanjiku-Kamau`),
    contractors: Array.from({ length: 50 }, (_, i) => `Otieno & Sons ${i} Ltd`),
    suppliers: Array.from({ length: 50 }, (_, i) => `Kilima Depot ${i} Limited`),
    idNumbers: Array.from({ length: 300 }, (_, i) => String(23_000_000 + i * 17)),
    phones: Array.from({ length: 400 }, (_, i) => `0722 ${String(100_000 + i * 31).padStart(6, '0')}`),
  };
  // Every pattern is compiled on its first use; that happens once per process, not per request.
  beforeAll(() => {
    const warm = minimiseForAi({ rawInput: 'Baraka0 Otieno, no injuries, call 0722 100000.', reportDate: '2026-12-14', timezone: 'UTC' }, records);
    healthTermsBlockingAi(warm.payload.notes, ['Lakeside Clinic'], false);
  });
  const notes = [
    fill((i) => `${firstNames[i % firstNames.length]}${sep(i)}Otieno${sep(i + 1)}`, '!'),
    fill((i) => `Otieno${sep(i)}&${sep(i + 2)}Sons${sep(i + 3)}`, '!'),
    fill((i) => `no${sep(i)}accidents${sep(i + 1)}or${sep(i + 2)}`, ' zq!'),
    fill((i) => `${String(23_000_000 + i * 17)}${sep(i)}`, 'x'),
    fill((i) => `+1${sep(i)}2${sep(i + 1)}`, 'x'),
    fill((i) => `a@b${sep(i)}`, '1'),
    fill((i) => `[Worker${sep(i)}${i}${sep(i + 1)}`, 'x'),
    ...GENERIC.slice(0, 8),
  ];

  it.each(notes.map((text, i): [number, string] => [i, text]))('notes %i', (_i, text) => {
    const report = { rawInput: text, reportDate: '2026-12-14', timezone: 'Africa/Nairobi' };
    const ms = runTime(() => {
      const minimised = minimiseForAi(report, records);
      healthTermsBlockingAi(minimised.payload.notes, ['Lakeside Clinic', 'Main Block'], false);
    });
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
  });

  it('each step on its own: redaction, names, health words and numbers', () => {
    for (const text of notes) {
      expect(runTime(() => redactForAi(text))).toBeLessThan(TIME_LIMIT_MS);
      expect(runTime(() => pseudonymise(text, records))).toBeLessThan(TIME_LIMIT_MS);
      expect(runTime(() => findHealthTerms(text, ['Lakeside Clinic']))).toBeLessThan(TIME_LIMIT_MS);
      expect(runTime(() => { numbersInText(text); durationHoursInText(text); })).toBeLessThan(TIME_LIMIT_MS);
    }
  });
});

describe('negative controls: the check catches patterns whose time grows faster than the text', () => {
  // Control patterns of the same purpose as two checks above, written the way
  // the check must catch: the first with a repeat that holds two runs of white
  // space, the second with an open-ended run before "@".
  const CONTROL_REPEAT = /\b(?:no|zero|nil|without|not\s+any|never\s+any)\s+(?:(?:accidents?|incidents?|reported|serious|major|minor|lost[\s-]time)\s+(?:or|and|\/)?\s*)*(?:injur(?:y|ies)|illness(?:es)?|sickness)\b/gi;
  const CONTROL_RUN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  const IN_USE_NEGATED = HEALTH_PATTERNS.find((re) => re.source.startsWith('\\b(?:no|zero|nil'))!;
  const IN_USE_EMAIL = REDACTION_PATTERNS[0]!;

  it('a repeat with two runs of white space: exceeds the limit within a few dozen words; the pattern in use does not', () => {
    expect(IN_USE_NEGATED).toBeDefined();
    let words = 0;
    let controlMs = 0;
    // Each extra word multiplies the time; stop as soon as the limit is passed.
    for (words = 4; words <= 40 && controlMs < TIME_LIMIT_MS; words++) {
      controlMs = matchTime(CONTROL_REPEAT, `no ${'accidents   '.repeat(words)}zq!`);
    }
    expect(controlMs).toBeGreaterThanOrEqual(TIME_LIMIT_MS);
    // The same shape, as long as the longest notes, for the pattern in use and for the whole check.
    const long = fill(() => 'accidents   ', ' zq!');
    expect(matchTime(IN_USE_NEGATED, `no ${long}`)).toBeLessThan(TIME_LIMIT_MS);
    expect(runTime(() => findHealthTerms(`no ${long}`.slice(0, MAX_NOTES_CHARS)))).toBeLessThan(TIME_LIMIT_MS);
  });

  it('an unbounded run tried from every position: exceeds the limit on the longest notes; the pattern in use does not', () => {
    const text = fill(() => 'a', '!');
    expect(matchTime(CONTROL_RUN, text)).toBeGreaterThanOrEqual(TIME_LIMIT_MS);
    expect(matchTime(IN_USE_EMAIL, text)).toBeLessThan(TIME_LIMIT_MS);
  });

  it('the patterns in use still find what they are for', () => {
    expect(findHealthTerms('No accidents or injuries today. Mason hurt his hand.')).toEqual(['hurt his hand']);
    expect(findHealthTerms('No  serious   or major\tinjuries reported.')).toEqual([]);
    expect(redactForAi('Write to stores@example.co.ke or call +44 20 7946 0958.').counts).toMatchObject({ email: 1, phone: 1 });
  });
});
