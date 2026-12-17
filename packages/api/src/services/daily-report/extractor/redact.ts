/**
 * Removal of contact details and personal identifiers from site notes before
 * they are sent to the AI provider. Only shapes that cannot be a site quantity
 * are touched, so counts, volumes, money amounts, gridlines, dates, times, bar
 * sizes and concrete grades stay exactly as written:
 *
 *  - e-mail addresses                                    → [email removed]
 *  - bank account numbers written after "account", "a/c", "acc" or "akaunti"
 *    (8 to 18 digits, spaces and hyphens allowed)        → [account number removed]
 *  - Kenyan phone numbers: 07xx / 01xx and other 10-digit numbers starting
 *    with 0 in the usual groupings (0712345678, 0712 345 678, 071 234 5678,
 *    0712-345-678, 020 234 5678), and +254 / 254 forms  → [phone removed]
 *  - other international numbers written with "+" and at least 8 digits
 *                                                        → [phone removed]
 *  - ID and passport numbers written after "ID", "I.D.", "national ID",
 *    "ID card", "passport" or "kitambulisho" (6 to 10 digits, up to two
 *    letters first), and numbers of 7 to 10 digits written after "No."
 *                                                        → [ID number removed]
 *  - KRA PINs: a letter, 9 digits, a letter (A123456789B) → [PIN removed]
 *  - payment codes, only when the notes mention M-Pesa or a payment: codes of
 *    10 letters and digits (QFT1ABC2DE), and codes written after "ref",
 *    "transaction", "receipt", "confirmation" or "code"  → [payment code removed]
 *
 * Numbers anywhere else are left as they are. The supervisor's saved notes
 * are never changed; only the copy sent to the provider is.
 */
import { assertScanLength } from './limits';

export const REDACTED_EMAIL = '[email removed]';
export const REDACTED_PHONE = '[phone removed]';
export const REDACTED_PIN = '[PIN removed]';
export const REDACTED_ID = '[ID number removed]';
export const REDACTED_ACCOUNT = '[account number removed]';
export const REDACTED_PAYMENT = '[payment code removed]';

/** Every marker the provider may see. */
export const REDACTION_MARKERS = [
  REDACTED_PHONE, REDACTED_EMAIL, REDACTED_PIN, REDACTED_ID, REDACTED_ACCOUNT, REDACTED_PAYMENT,
] as const;

export interface RedactionCounts {
  email:      number;
  phone:      number;
  pin:        number;
  idNumber:   number;
  account:    number;
  paymentRef: number;
}

export interface RedactionResult {
  text:   string;
  counts: RedactionCounts;
}

export const emptyRedactionCounts = (): RedactionCounts =>
  ({ email: 0, phone: 0, pin: 0, idNumber: 0, account: 0, paymentRef: 0 });

// Each pattern below takes time in proportion to the length of the text
// (limits.ts, ai-pattern-timing.test.ts).

// The parts of an address have bounded lengths: up to 64 characters before
// "@", labels of up to 63, at most 9 dots, and a last label of 2 to 24 letters.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;

// A separator inside a phone number: one space or hyphen.
const S = '[ -]?';
const KENYA_LOCAL = [
  `0\\d{9}`,                          // 0712345678
  `0\\d{3}${S}\\d{3}${S}\\d{3}`,      // 0712 345 678
  `0\\d{2}${S}\\d{3}${S}\\d{4}`,      // 071 234 5678 · 020 234 5678
  `0\\d{3}${S}\\d{6}`,                // 0712 345678
].join('|');
const KENYA_INTL = [
  `(?:\\+|00)254${S}\\(?0?\\)?${S}\\d{3}${S}\\d{3}${S}\\d{3}`, // +254 712 345 678 · +254 (0)712 345 678 · 00254…
  `254${S}\\d{3}${S}\\d{3}${S}\\d{3}`,                         // 254712345678 · 254 712 345 678
].join('|');
// Any other number written with a leading "+" and 8 to 15 digits, one digit at
// a time, each with an optional separator and brackets.
const OTHER_INTL = `\\+\\d(?:${S}\\(?\\d\\)?){7,14}`;

// Not inside a longer number or word, and not right after a decimal point.
const PHONE = new RegExp(`(?<![\\w.+])(?:${KENYA_INTL}|${KENYA_LOCAL}|${OTHER_INTL})(?![\\w])`, 'g');

const KRA_PIN = /(?<![\w-])[A-Z]\d{9}[A-Z](?![\w-])/gi;

// Between a keyword and the number: spaces, ":", "#", ".", "-", and an optional
// "no." / "number" / "namba".
const LINK = String.raw`[\s:#.\-]*(?:(?:no|nos|number|namba|nambari)\b\.?[\s:#.\-]*)?`;

// "ID 12345678", "ID No. 12345678", "I.D. 12345678", "national ID: 12345678",
// "passport AK1234567", "kitambulisho 12345678".
const ID_AFTER_KEYWORD = new RegExp(
  String.raw`(\b(?:(?:national\s+id|id\s*card|id|passport|kitambulisho)\b|i\.\s?d\b\.?)${LINK})([A-Z]{0,2}\d{6,10})(?![\w-])`,
  'gi',
);
// "No. 12345678": 7 to 10 digits after a bare "No.".
const ID_AFTER_NO = new RegExp(String.raw`(\bno\b\.?[\s:#\-]*)([A-Z]{0,2}\d{7,10})(?![\w-])`, 'gi');

// "account 0123456789", "a/c no. 1234 5678 9012", "acc: 01-234-5678901".
const ACCOUNT_AFTER_KEYWORD = new RegExp(
  String.raw`(\b(?:bank\s+account|account|acct|acc|a\/c|akaunti)\b${LINK})(\d[\d -]{6,22}\d)(?![\w-])`,
  'gi',
);

const PAYMENT_CONTEXT = /\b(?:m-?pesa|payments?|paid|pay|paybill|till|lipa|malipo|transaction|receipt)\b/i;
// Codes of 10 letters and digits with at least one digit and two letters ("QFT1ABC2DE").
const PAYMENT_CODE = /(?<![\w-])(?=[A-Z]{0,9}\d)(?=\d{0,8}[A-Z]\d{0,8}[A-Z])[A-Z0-9]{10}(?![\w-])/gi;
// A code with at least one digit, written after "ref", "transaction", "receipt", "confirmation" or "code".
const PAYMENT_AFTER_KEYWORD = new RegExp(
  String.raw`(\b(?:ref|reference|transaction|trans|receipt|confirmation|code)\b${LINK})(?=[A-Z]{0,19}\d)([A-Z0-9]{6,20})(?![\w-])`,
  'gi',
);

/** Every pattern above, for the timing tests (ai-pattern-timing.test.ts). */
export const REDACTION_PATTERNS: readonly RegExp[] = [
  EMAIL, PHONE, KRA_PIN, ID_AFTER_KEYWORD, ID_AFTER_NO, ACCOUNT_AFTER_KEYWORD, PAYMENT_CONTEXT, PAYMENT_CODE,
  PAYMENT_AFTER_KEYWORD,
];

const digitCount = (s: string) => s.replace(/\D/g, '').length;

/** Throws NotesTooLongForAiError for a text longer than MAX_SCAN_CHARS. */
export function redactForAi(text: string): RedactionResult {
  const counts = emptyRedactionCounts();
  let out = String(text ?? '');
  assertScanLength(out);
  // E-mails first, so digits inside an address are never read as another number.
  if (out.includes('@')) out = out.replace(EMAIL, () => { counts.email += 1; return REDACTED_EMAIL; });
  // Account numbers before phone numbers: an account number may start with 0.
  out = out.replace(ACCOUNT_AFTER_KEYWORD, (match: string, lead: string, number: string) => {
    const digits = digitCount(number);
    if (digits < 8 || digits > 18) return match;
    counts.account += 1;
    return `${lead}${REDACTED_ACCOUNT}`;
  });
  out = out.replace(PHONE, (match) => {
    const digits = digitCount(match);
    // "+" numbers: 8-15 digits (E.164 allows at most 15); the other shapes are exact by construction.
    if (match.trimStart().startsWith('+') && !match.includes('254') && (digits < 8 || digits > 15)) return match;
    counts.phone += 1;
    return REDACTED_PHONE;
  });
  out = out.replace(ID_AFTER_KEYWORD, (_m, lead: string) => { counts.idNumber += 1; return `${lead}${REDACTED_ID}`; });
  out = out.replace(ID_AFTER_NO, (_m, lead: string) => { counts.idNumber += 1; return `${lead}${REDACTED_ID}`; });
  out = out.replace(KRA_PIN, () => { counts.pin += 1; return REDACTED_PIN; });
  if (PAYMENT_CONTEXT.test(out)) {
    out = out.replace(PAYMENT_AFTER_KEYWORD, (_m, lead: string) => { counts.paymentRef += 1; return `${lead}${REDACTED_PAYMENT}`; });
    out = out.replace(PAYMENT_CODE, () => { counts.paymentRef += 1; return REDACTED_PAYMENT; });
  }
  return { text: out, counts };
}
