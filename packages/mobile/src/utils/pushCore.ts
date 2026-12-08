/**
 * Push notification steps without React Native imports, so the Node tests
 * (tests/push.test.ts) can run them. src/utils/push.ts supplies the device
 * calls.
 *
 * Push is off unless the build sets EXPO_PUBLIC_PUSH_ENABLED to exactly
 * "true". While it is off, no step runs: no notification channel, no
 * permission prompt and no push token request, so callers get null.
 */

/** Only the exact value "true" turns push on. */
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

/** The device's push token without prompting, or null (push off, or unavailable). */
export async function lookupPushToken(
  enabled: boolean,
  steps: Pick<PushSteps, 'available' | 'token'>,
): Promise<string | null> {
  if (!enabled || !steps.available()) return null;
  return steps.token();
}

/**
 * Asks for notification permission (only if not yet granted) and returns the
 * push token, or null when push is off, unavailable or not permitted.
 */
export async function registerPush(enabled: boolean, steps: PushSteps): Promise<string | null> {
  if (!enabled || !steps.available()) return null;

  await steps.ensureChannel();

  const existing = await steps.permissionStatus();
  const finalStatus = existing === 'granted' ? existing : await steps.requestPermission();
  if (finalStatus !== 'granted') return null;

  return steps.token();
}
