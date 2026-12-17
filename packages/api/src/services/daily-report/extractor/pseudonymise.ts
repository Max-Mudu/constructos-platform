import { assertScanLength } from './limits';
import { REDACTED_ID, REDACTED_PHONE } from './redact';

/**
 * Names and identifiers held in records the user may read (ai-records.ts) are
 * taken out of the copy of the notes sent to the AI provider:
 *
 *  - names of workers, team members (users), contractors, suppliers and contact
 *    people (worker emergency contacts, contractor and supplier contacts,
 *    delivery drivers) become placeholders: [Worker 1], [Person 2],
 *    [Contractor 1], [Supplier 3]. Matching is by whole word and ignores case.
 *    A person's full name matches, and so does each first name or surname of
 *    at least 3 letters on its own ("Otieno", "Otieno's"). A business matches
 *    by its full name, with or without "Ltd", "Limited", "Co" and the like.
 *  - ID numbers and phone numbers on file are replaced wherever they appear,
 *    in any grouping, with [ID number removed] / [phone removed].
 *
 * A name written the same way always gets the same placeholder within one
 * request ("Otieno" and "OTIENO" get one each, so each is put back exactly as
 * written). The placeholders in the returned draft are put back to the names
 * as the notes wrote them (restore). The mapping lives only in this closure
 * for the one request: it is never stored, logged or returned to a client.
 *
 * Names that are not in those records (a visitor, an inspector, a person the
 * user's records do not show) are not recognised here and are sent as
 * written; the user sees the text to send before it is sent.
 *
 * The text is read in one pass of words: names are looked up in a map, never
 * built into a pattern, so the work grows with the length of the text.
 */

export type NameKind = 'worker' | 'person' | 'contractor' | 'supplier';

/** Records the user may read, as plain strings. Empty and missing values are ignored. */
export interface CompanyRecords {
  /** Workers' full names. */
  workers:     ReadonlyArray<string | null | undefined>;
  /** Team members, contact people, emergency contacts, drivers: full names. */
  people:      ReadonlyArray<string | null | undefined>;
  contractors: ReadonlyArray<string | null | undefined>;
  suppliers:   ReadonlyArray<string | null | undefined>;
  /** ID and passport numbers on file. */
  idNumbers:   ReadonlyArray<string | null | undefined>;
  /** Phone numbers on file. */
  phones:      ReadonlyArray<string | null | undefined>;
}

export const NO_RECORDS: CompanyRecords = {
  workers: [], people: [], contractors: [], suppliers: [], idNumbers: [], phones: [],
};

export interface PseudonymCounts {
  /** Names replaced with a placeholder. */
  names:    number;
  /** ID numbers on file that were removed. */
  idNumber: number;
  /** Phone numbers on file that were removed. */
  phone:    number;
}

export interface Pseudonymised {
  text:   string;
  counts: PseudonymCounts;
  /** Puts the names back into every string of `value` (a JSON value); returns a copy, or `value` itself when nothing was replaced. */
  restore<T>(value: T): T;
}

const LABELS: Record<NameKind, string> = {
  worker: 'Worker', person: 'Person', contractor: 'Contractor', supplier: 'Supplier',
};

/** A placeholder as the provider sees it. Digits in it are not the supervisor's numbers. */
export const PLACEHOLDER = /\[\s*(Worker|Person|Contractor|Supplier)\s+(\d{1,4})\s*\]/gi;

// A word: letters and digits, with apostrophes inside ("O'Brien", "Otieno's").
// Hyphens separate words, so "Wanjiku-Kamau" is two words and "Kamau-led" finds "Kamau".
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
// What may stand between the words of one name: spaces, a hyphen, or "&" / "." with spaces.
const NAME_GAP = /^(?:[ \t]+|[ \t]*[-&.][ \t]*)$/;
const MAX_NAME_GAP = 16;
const POSSESSIVE = /['’]s$/i;

const HONORIFICS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'eng', 'engr', 'prof', 'hon', 'rev', 'sir', 'madam',
  'mzee', 'mama', 'baba', 'bw', 'bi',
]);
const BUSINESS_SUFFIXES = new Set(['ltd', 'limited', 'co', 'company', 'plc', 'llc', 'inc']);

const MIN_PART_LETTERS = 3;
const MAX_NAME_WORDS = 6;

const letterCount = (word: string) => (word.match(/\p{L}/gu) ?? []).length;
const keyWord = (word: string) => word.normalize('NFC').toLowerCase().replace(/’/g, "'");
const wordsOf = (text: string) => [...String(text ?? '').normalize('NFC').matchAll(WORD)].map((m) => m[0]);

/** Name keys (lower-case words joined by one space) and the kinds of record they come from. */
function nameKeys(records: CompanyRecords): Map<string, Set<NameKind>> {
  const keys = new Map<string, Set<NameKind>>();
  const add = (words: string[], kind: NameKind) => {
    if (words.length === 0 || words.length > MAX_NAME_WORDS) return;
    const key = words.map(keyWord).join(' ');
    if (words.length === 1 && letterCount(key) < MIN_PART_LETTERS) return;
    if (letterCount(key) === 0) return;
    let kinds = keys.get(key);
    if (!kinds) keys.set(key, (kinds = new Set()));
    kinds.add(kind);
  };
  const person = (name: string | null | undefined, kind: NameKind) => {
    const words = wordsOf(name ?? '').filter((w) => !HONORIFICS.has(keyWord(w)));
    add(words, kind);                                   // the full name
    for (const word of words) {                         // each first name or surname of 3+ letters
      if (letterCount(word) >= MIN_PART_LETTERS) add([word], kind);
    }
  };
  const business = (name: string | null | undefined, kind: NameKind) => {
    const words = wordsOf(name ?? '');
    add(words, kind);
    const trimmed = [...words];
    while (trimmed.length > 1 && BUSINESS_SUFFIXES.has(keyWord(trimmed[trimmed.length - 1]!))) trimmed.pop();
    if (trimmed.length !== words.length) add(trimmed, kind);
  };
  for (const name of records.workers) person(name, 'worker');
  for (const name of records.people) person(name, 'person');
  for (const name of records.contractors) business(name, 'contractor');
  for (const name of records.suppliers) business(name, 'supplier');
  return keys;
}

function labelFor(kinds: Set<NameKind>): string {
  return kinds.size === 1 ? LABELS[[...kinds][0]!] : LABELS.person;
}

const compactId = (value: string) => value.toUpperCase().replace(/[\s-]/g, '');
const digitsOf = (value: string) => value.replace(/\D/g, '');

/** ID numbers (6+ characters, 5+ digits) and the last 9 digits of phone numbers (9+ digits) on file. */
function identifierSets(records: CompanyRecords): { ids: Set<string>; phones: Set<string> } {
  const ids = new Set<string>();
  for (const raw of records.idNumbers) {
    const id = compactId(String(raw ?? ''));
    if (id.length >= 6 && digitsOf(id).length >= 5 && /^[A-Z0-9]+$/.test(id)) ids.add(id);
  }
  const phones = new Set<string>();
  for (const raw of records.phones) {
    const digits = digitsOf(String(raw ?? ''));
    if (digits.length >= 9) phones.add(digits.slice(-9));
  }
  return { ids, phones };
}

// Digit groups, single spaces or hyphens between them, optionally led by up to two letters.
const NUMBER_RUN = /(?<![\p{L}\p{N}])(?:[A-Za-z]{1,2})?\d(?:[ -]?\d){5,15}(?![\p{L}\p{N}])/gu;

function removeKnownIdentifiers(text: string, ids: Set<string>, phones: Set<string>, counts: PseudonymCounts): string {
  if (ids.size === 0 && phones.size === 0) return text;
  const known = (candidate: string): string | null => {
    if (ids.has(compactId(candidate))) return REDACTED_ID;
    const digits = digitsOf(candidate);
    if (digits.length >= 9 && digits.length <= 13 && phones.has(digits.slice(-9))) return REDACTED_PHONE;
    return null;
  };
  return text.replace(NUMBER_RUN, (run) => {
    const whole = known(run);
    if (whole !== null) {
      if (whole === REDACTED_ID) counts.idNumber += 1; else counts.phone += 1;
      return whole;
    }
    // A known number written next to another number: check each group on its own.
    return run.replace(/[A-Za-z0-9]+/g, (group) => {
      const marker = group.length >= 6 ? known(group) : null;
      if (marker === null) return group;
      if (marker === REDACTED_ID) counts.idNumber += 1; else counts.phone += 1;
      return marker;
    });
  });
}

interface Token { start: number; end: number; raw: string }

/**
 * Replaces the company's names and identifiers in `text`. Text that already
 * looks like a placeholder is turned into "(Worker 1)" first, so restore()
 * never changes anything the supervisor wrote.
 */
export function pseudonymise(input: string, records: CompanyRecords): Pseudonymised {
  const counts: PseudonymCounts = { names: 0, idNumber: 0, phone: 0 };
  assertScanLength(String(input ?? ''));
  let text = String(input ?? '').normalize('NFC')
    .replace(PLACEHOLDER, (_m, label: string, n: string) => `(${label} ${n})`);

  const { ids, phones } = identifierSets(records);
  text = removeKnownIdentifiers(text, ids, phones, counts);

  const keys = nameKeys(records);
  const placeholderOf = new Map<string, string>();   // the name as written → placeholder
  const surfaceOf = new Map<string, string>();       // placeholder → the name as first written
  const used: Record<string, number> = {};

  const spans: Array<{ start: number; end: number; placeholder: string }> = [];
  if (keys.size > 0) {
    const tokens: Token[] = [...text.matchAll(WORD)].map((m) => ({ start: m.index!, end: m.index! + m[0].length, raw: m[0] }));
    const tokenKeys = tokens.map((t) => keyWord(t.raw));
    // The most words of a name that starts with each word; a word that starts no name is passed over at once.
    const longestFrom = new Map<string, number>();
    for (const key of keys.keys()) {
      const words = key.split(' ');
      longestFrom.set(words[0]!, Math.max(longestFrom.get(words[0]!) ?? 0, words.length));
    }
    const joined = (from: number, n: number) => {
      for (let k = from; k < from + n - 1; k++) {
        const gapStart = tokens[k]!.end;
        const gapEnd = tokens[k + 1]!.start;
        if (gapEnd - gapStart > MAX_NAME_GAP || !NAME_GAP.test(text.slice(gapStart, gapEnd))) return false;
      }
      return true;
    };
    let i = 0;
    while (i < tokens.length) {
      let matched = 0;
      const first = tokens[i]!;
      // A one-word name may also be written with "'s" ("Baraka's").
      const longest = Math.max(
        longestFrom.get(tokenKeys[i]!) ?? 0,
        POSSESSIVE.test(first.raw) && longestFrom.has(keyWord(first.raw.slice(0, -2))) ? 1 : 0,
      );
      for (let n = Math.min(longest, MAX_NAME_WORDS, tokens.length - i); n >= 1 && matched === 0; n--) {
        if (!joined(i, n)) continue;
        const last = tokens[i + n - 1]!;
        const lastForms = POSSESSIVE.test(last.raw)
          ? [{ word: last.raw, end: last.end }, { word: last.raw.slice(0, -2), end: last.end - 2 }]
          : [{ word: last.raw, end: last.end }];
        for (const form of lastForms) {
          const key = [...tokenKeys.slice(i, i + n - 1), keyWord(form.word)].join(' ');
          const kinds = keys.get(key);
          if (!kinds) continue;
          const surface = text.slice(tokens[i]!.start, form.end);
          let placeholder = placeholderOf.get(surface);
          if (placeholder === undefined) {
            const label = labelFor(kinds);
            used[label] = (used[label] ?? 0) + 1;
            placeholder = `[${label} ${used[label]}]`;
            placeholderOf.set(surface, placeholder);
            surfaceOf.set(placeholder, surface);
          }
          spans.push({ start: tokens[i]!.start, end: form.end, placeholder });
          matched = n;
          break;
        }
      }
      i += matched > 0 ? matched : 1;
    }
  }

  let out = '';
  let at = 0;
  for (const span of spans) {
    out += text.slice(at, span.start) + span.placeholder;
    at = span.end;
  }
  out += text.slice(at);
  counts.names = spans.length;

  const restoreString = (value: string) => value.replace(PLACEHOLDER, (m, label: string, n: string) => {
    const canonical = `[${label.charAt(0).toUpperCase()}${label.slice(1).toLowerCase()} ${Number(n)}]`;
    return surfaceOf.get(canonical) ?? m;
  });
  const restoreValue = (value: unknown): unknown => {
    if (typeof value === 'string') return restoreString(value);
    if (Array.isArray(value)) return value.map(restoreValue);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, restoreValue(v)]));
    }
    return value;
  };

  return {
    text: out,
    counts,
    restore: <T>(value: T): T => (surfaceOf.size === 0 ? value : restoreValue(value) as T),
  };
}

/** The patterns that read the notes, for the timing tests (ai-pattern-timing.test.ts). */
export const PSEUDONYMISE_PATTERNS: readonly RegExp[] = [PLACEHOLDER, WORD, NUMBER_RUN];

/** The text without placeholders: their digits are not numbers the supervisor wrote. */
export function withoutPlaceholders(text: string): string {
  return String(text ?? '').replace(PLACEHOLDER, ' ');
}
