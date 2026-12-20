/**
 * Numbers typed into a form: hours, quantities, the low stock limit.
 *
 * parseFloat reads only the start of a text ("1,500" is 1, "7,5" is 7), so a
 * wrong figure was saved without a word. Here the whole text is a number, or
 * it is refused and the person is told what to type.
 *
 * A point is always the decimal sign. A comma is one too, because the number
 * pad of some regions has no point, except where it can mean thousands: "7,5"
 * and "0,250" are read, "1,500" is not.
 *
 * Pure (no React Native imports) so it can be exercised with plain Node.
 */

/** 1 to 3 digits (not 0), a comma and exactly 3 digits: 1.5 or 1500? */
const COMMA_CAN_MEAN_THOUSANDS = /^(?!0+,)\d{1,3},\d{3}$/;

/** The number typed, 0 or more, or null when it is refused. The form checks its own limits. */
export function parseTypedNumber(text: string): number | null {
  const typed = text.trim();
  if (!/^\d*[.,]?\d+$/.test(typed) || COMMA_CAN_MEAN_THOUSANDS.test(typed)) return null;
  return Number(typed.replace(',', '.'));
}

/** What to tell the person: the field's own rule, or how to type a number that was refused for its comma. */
export function refusedNumberMessage(text: string, rule: string, example = '1500'): string {
  return text.includes(',') && parseTypedNumber(text) === null
    ? `Type the number without a comma, for example ${example}`
    : rule;
}
