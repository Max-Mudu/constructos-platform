import { assertScanLength } from './limits';

/**
 * Clear mentions of injuries or health in site notes, in English and Swahili
 * (including common Sheng spellings). While SENSITIVE_DATA_FIELDS is disabled
 * the API does not send such notes to the AI provider: the supervisor removes
 * the details or fills in the report manually (daily-report.service.ts).
 *
 * The list is deliberately narrow. Words with an ordinary construction meaning
 * are left out: "bleeding" (concrete), "dead load", "wound" (cable), "burn",
 * "cut" on its own, "collapsed", and the Swahili "kutumia" (to use), which
 * contains "umia". Statements that nobody was hurt ("no injuries", "nobody was
 * hurt", "hakuna majeraha") and a few place names ("Homa Bay", "Hospital Road")
 * are not counted. A word that is part of the project or site name (for
 * example "Clinic" in "Lakeside Clinic") is ignored.
 *
 * The text is checked with every run of white space made one space, so the
 * patterns use single spaces, and every repeat in them is bounded: checking
 * takes time in proportion to the length of the text (limits.ts).
 */
const EN: readonly RegExp[] = [
  /\binjur(?:y|ies|ed|e|es|ing)\b/gi,
  /\bwounded\b/gi,
  /\bhurt\b/gi,
  /\bhospital(?:s|i[sz]ed|i[sz]ation)?\b/gi,
  /\bclinic(?:s)?\b/gi,
  /\bambulance\b/gi,
  /\bfirst[ -]aid\b/gi,
  /\bmedical\b/gi,
  /\bmedic(?:s)?\b/gi,
  /\bdoctor(?:s)?\b/gi,
  /\bnurse(?:s)?\b/gi,
  /\bsick(?:ness)?\b/gi,
  /\billness\b/gi,
  /\b(?:fell|feeling|felt|is|was|were|are|got) ill\b/gi,
  /\bfever\b/gi,
  /\bmalaria\b/gi,
  /\btyphoid\b/gi,
  /\bcholera\b/gi,
  /\bcovid(?:-?19)?\b/gi,
  /\bhiv\b/gi,
  /\bpregnan(?:t|cy)\b/gi,
  /\bunconscious\b/gi,
  /\bfainted\b/gi,
  /\bconcussion\b/gi,
  /\bstitches\b/gi,
  /\belectrocuted\b/gi,
  /\bblood\b/gi,
  /\bfatal(?:ity|ities)?\b/gi,
  /\bdied\b/gi,
  /\bdeath\b/gi,
  /\bpassed away\b/gi,
  /\b(?:broke|broken|fractured?|sprained?|dislocated?|cut|hurt|injured|burnt|burned|crushed) (?:(?:his|her|their|my|a|the|one) ?)?(?:arm|leg|hand|finger|foot|feet|wrist|ankle|knee|back|head|eye|rib|shoulder|toe|neck)s?\b/gi,
];

// Up to 24 letters before or after a Swahili stem: a prefix such as "wali" or
// "aliye", a suffix such as "wa" or "ni".
const SW: readonly RegExp[] = [
  /\b\w{0,24}jeruhi\w{0,24}/gi,               // kujeruhiwa, alijeruhiwa, majeruhi
  /\b\w{0,24}jeraha\b/gi,                     // jeraha, majeraha
  /\bhospitali(?:ni)?\b/gi,
  /\bzahanati(?:ni)?\b/gi,
  /\bkliniki(?:ni)?\b/gi,
  /\bhosi\b/gi,                               // Sheng: hospital
  /\b\w{0,24}gonjwa\b/gi,                     // mgonjwa, wagonjwa, ugonjwa, magonjwa
  /\b(?:ana|ali|ame|wana|wali|wame|ku|nili|nime|tuli|tume|hu)ugua\b/gi,
  /\b(?:ana|ali|ame|wana|wali|wame|ku|nili|nime|tuli|tume|ata|wata|hu)umi(?:a|wa|zwa)\b/gi, // aliumia, ameumia, kuumia
  /\b(?:ana|ali|ame|wana|wali|wame|ku)umwa\b/gi, // anaumwa: is sick
  /\bhoma\b/gi,
  /\bdamu\b/gi,
  /\b\w{0,24}daktari\b/gi,
  /\b\w{0,24}uguzi\b/gi,                      // muuguzi, wauguzi
  /\bhuduma ya kwanza\b/gi,
  /\b\w{0,24}jamzito\b/gi,
  /\bujauzito\b/gi,
  /\b\w{0,24}fariki\b/gi,
  /\b(?:kifo|vifo)\b/gi,
  /\b(?:ali|ame|wali|wame|ku)zimia\b/gi,
  /\b\w{0,24}vunjika (?:mguu|mkono|kidole|mbavu)\b/gi,
];

/** "No one was hurt" and the like: removed before matching. Up to four words between "no" and "injuries". */
const NEGATED: readonly RegExp[] = [
  /\b(?:no|zero|nil|without|not any|never any) (?:(?:accidents?|incidents?|reported|serious|major|minor|lost[ -]time) (?:(?:or|and|\/) ?)?){0,4}(?:injur(?:y|ies)|illness(?:es)?|sickness)\b/gi,
  /\b(?:no ?one|nobody|none|no workers?) (?:(?:was|were|got|has been|have been|is) ?)?(?:injured|hurt|sick)\b/gi,
  /\bhakuna (?:aliye|walio)?(?:umia|jeruhiwa|ugua)\b/gi,
  /\bhakuna (?:majeraha|jeraha|majeruhi|mgonjwa|wagonjwa|ajali wala majeraha)\b/gi,
];

/** Place names that contain a listed word: removed before matching. */
const PLACES: readonly RegExp[] = [
  /\bhoma bay\b/gi,
  /\bhospital (?:road|rd|street|st|hill|way|avenue|ave|junction|stage)\b/gi,
  /\bbarabara ya hospitali\b/gi,
];

/** Every pattern above, for the timing tests (ai-pattern-timing.test.ts). */
export const HEALTH_PATTERNS: readonly RegExp[] = [...EN, ...SW, ...NEGATED, ...PLACES];

const MAX_TERMS = 5;

/**
 * The health or injury words found in `text` (lower case, at most five, in
 * order of appearance). `ignore` holds names whose words are not counted, such
 * as the project and site names. Throws NotesTooLongForAiError for a text
 * longer than MAX_SCAN_CHARS.
 */
export function findHealthTerms(text: string, ignore: readonly string[] = []): string[] {
  const source = String(text ?? '');
  assertScanLength(source);
  let scan = source.replace(/\s+/g, ' ');
  // Same-length replacement keeps positions, so overlapping matches compare correctly.
  for (const re of [...NEGATED, ...PLACES]) scan = scan.replace(re, (m) => ' '.repeat(m.length));
  // Whole words of the names: "Clinic" in "Lakeside Clinic" is ignored, "hurt" in "Hurtwood" is not.
  const ignoredWords = new Set(ignore.flatMap((name) => String(name ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter(Boolean));

  const found: Array<{ start: number; end: number; term: string }> = [];
  for (const re of [...EN, ...SW]) {
    re.lastIndex = 0;
    for (const m of scan.matchAll(re)) {
      const term = m[0].toLowerCase().trim();
      if (!term || term.split(' ').every((word) => ignoredWords.has(word))) continue;
      const start = m.index ?? 0;
      found.push({ start, end: start + m[0].length, term });
    }
  }
  // In order of appearance; of overlapping matches the longest ("injured his
  // hand" rather than "injured") is kept.
  found.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const terms: string[] = [];
  let lastEnd = -1;
  for (const { start, end, term } of found) {
    if (start < lastEnd) continue;
    lastEnd = end;
    if (!terms.includes(term)) terms.push(term);
    if (terms.length === MAX_TERMS) break;
  }
  return terms;
}
