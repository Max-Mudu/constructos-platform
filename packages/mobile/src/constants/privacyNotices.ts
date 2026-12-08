// Short notices shown by free-text fields and the delivery photo action.
// Static: every build shows them, whatever the server's settings.
// Placement (kept in step by tests/privacyNotices.test.ts):
//   HEALTH_NOTICE         attendance notes, labour notes, schedule delay or
//                         block reason, schedule execution notes, instruction
//                         description;
//   DELIVERY_PHOTO_NOTICE the new delivery's photo action.

export const HEALTH_NOTICE = 'Do not enter health or family information.';
export const DELIVERY_PHOTO_NOTICE = 'Photograph the delivery only, not people.';
