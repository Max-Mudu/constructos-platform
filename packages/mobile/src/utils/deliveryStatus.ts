/**
 * What a delivery's acceptance status and condition on arrival are called on
 * screen. The API value (`partially_accepted`, `partial`, ...) is never
 * shown. The decision buttons in the delivery detail keep their own action
 * wording (Accept, Partial Accept, Reject). Plain TypeScript with no React
 * Native import, so it is unit-tested in Node (tests/deliveryStatus.test.ts).
 */
import type { AcceptanceStatus, DeliveryCondition } from '../types';

export const ACCEPTANCE_STATUS_LABEL: Record<AcceptanceStatus, string> = {
  accepted:           'Accepted',
  partially_accepted: 'Partially Accepted',
  rejected:           'Rejected',
};

/** A delivery with no acceptance decision yet (the "Pending" filter chip). */
export const NO_ACCEPTANCE_LABEL = 'Pending';

/** A value this app does not know yet, in words rather than as the raw value. */
function inWords(value: string): string {
  const words = value.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The label of an acceptance status, or "Pending" when there is no decision yet. */
export function acceptanceStatusLabel(status: AcceptanceStatus | null | undefined): string {
  if (!status) return NO_ACCEPTANCE_LABEL;
  return ACCEPTANCE_STATUS_LABEL[status] ?? inWords(String(status));
}

/** The delivery's condition on arrival, as shown in the delivery detail. */
export const DELIVERY_CONDITION_LABEL: Record<DeliveryCondition, string> = {
  good:      'Good',
  damaged:   'Damaged',
  partial:   'Partial',
  incorrect: 'Incorrect',
};

export function deliveryConditionLabel(condition: DeliveryCondition | null | undefined): string {
  if (!condition) return '—';
  return DELIVERY_CONDITION_LABEL[condition] ?? inWords(String(condition));
}
