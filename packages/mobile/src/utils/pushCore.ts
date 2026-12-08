/**
 * Push notification steps without React Native imports, so the Node tests
 * (tests/push.test.ts) can run them. src/utils/push.ts supplies the device
 * calls.
 *
 * Registration (sign-in and startup) is off unless the build sets
 * EXPO_PUBLIC_PUSH_ENABLED to exactly "true". While it is off, no step runs:
 * no notification channel, no permission prompt and no push token request.
 *
 * The log-out cleanup does not depend on the build flag: when notification
 * permission is already granted it looks up this device's token and asks the
 * API to remove it. It never prompts.
 */

/** Only the exact value "true" turns registration on. */
export function isPushEnabled(value: string | undefined): boolean {
  return value === 'true';
}

export interface PushSteps {
  /** False on simulators and emulators, and in Expo Go on Android. */
  available: () => boolean;
  /** Creates the Android notification channel (nothing on iOS). */
  ensureChannel: () => Promise<void>;
  /** The current permission status, without prompting. */
  permissionStatus: () => Promise<string>;
  /** Shows the system permission prompt; resolves to the new status. */
  requestPermission: () => Promise<string>;
  /** Requests the Expo push token. */
  token: () => Promise<string>;
}

type LookupSteps = Pick<PushSteps, 'available' | 'permissionStatus' | 'token'>;

/**
 * Asks for notification permission (only if not yet granted) and returns the
 * push token, or null when registration is off, unavailable or not permitted.
 */
export async function registerPush(enabled: boolean, steps: PushSteps): Promise<string | null> {
  if (!enabled || !steps.available()) return null;

  await steps.ensureChannel();

  const existing = await steps.permissionStatus();
  const finalStatus = existing === 'granted' ? existing : await steps.requestPermission();
  if (finalStatus !== 'granted') return null;

  return steps.token();
}

/**
 * The device's push token without prompting, or null. Looked up only when
 * notification permission is already granted.
 */
export async function lookupPushToken(steps: LookupSteps): Promise<string | null> {
  if (!steps.available()) return null;
  if ((await steps.permissionStatus()) !== 'granted') return null;
  return steps.token();
}

/**
 * Log-out cleanup: if this device has a push token (permission already
 * granted), asks the API to remove it. `limit` bounds the lookup so it cannot
 * hold up log-out. Never prompts and never throws.
 */
export async function forgetPushToken(
  steps: LookupSteps,
  unregister: (token: string) => Promise<void>,
  limit: (lookup: Promise<string | null>) => Promise<string | null>,
): Promise<void> {
  try {
    const token = await limit(lookupPushToken(steps));
    if (token) await unregister(token);
  } catch {
    // Non-fatal: log-out continues.
  }
}
