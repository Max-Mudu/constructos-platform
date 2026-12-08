/**
 * What a delivery's acceptance status is called on screen. The API value
 * (`partially_accepted`, ...) is never shown. The decision buttons in the
 * delivery detail keep their own action wording (Accept, Partial Accept,
 * Reject). Plain TypeScript with no React Native import, so it is unit-tested
 * in Node (tests/deliveryStatus.test.ts).
 */
import type { AcceptanceStatus } from '../types';

export const ACCEPTANCE_STATUS_LABEL: Record<AcceptanceStatus, string> = {
  accepted:           'Accepted',
  partially_accepted: 'Partially Accepted',
  rejected:           'Rejected',
};

/** A delivery with no acceptance decision yet (the "Pending" filter chip). */
export const NO_ACCEPTANCE_LABEL = 'Pending';

/** The label; a value this app does not know yet is shown in words, not as the raw value. */
export function acceptanceStatusLabel(status: AcceptanceStatus | null | undefined): string {
  if (!status) return NO_ACCEPTANCE_LABEL;
  const known = ACCEPTANCE_STATUS_LABEL[status];
  if (known) return known;
  const words = String(status).replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
