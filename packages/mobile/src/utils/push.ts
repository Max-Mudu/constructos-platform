/**
 * Expo push token helpers shared by login (register) and logout (unregister).
 *
 * Registration is off unless the build sets EXPO_PUBLIC_PUSH_ENABLED=true.
 * While it is off, registration returns null at once: no permission prompt,
 * no notification channel and no token request. The log-out cleanup runs
 * whatever the flag, but only when permission is already granted, and never
 * prompts. Notifications fetched from the API inside the app are not
 * affected. The steps are in ./pushCore.ts.
 */
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { forgetPushToken, isPushEnabled, registerPush, type PushSteps } from './pushCore';
import { withTimeout } from './withTimeout';

/**
 * Fixed when the app is built: Expo inlines EXPO_PUBLIC_* values only where
 * the code reads process.env.EXPO_PUBLIC_<NAME> directly.
 */
export const PUSH_ENABLED: boolean = isPushEnabled(process.env.EXPO_PUBLIC_PUSH_ENABLED);

function easProjectId(): string | undefined {
  return (
    (Constants.expoConfig?.extra?.eas?.projectId as string | undefined) ??
    Constants.easConfig?.projectId ??
    undefined
  );
}

/**
 * Android 8+ delivers notifications only through a channel, and Android 13+
 * shows the POST_NOTIFICATIONS prompt only once a channel exists. The API
 * sends without a channelId, so Expo routes to the "default" channel.
 */
async function ensureAndroidChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('default', {
    name:       'Default',
    importance: Notifications.AndroidImportance.DEFAULT,
  });
}

/**
 * Expo Go on Android no longer supports remote push (removed in SDK 53); the
 * push-token APIs throw there. Development and store builds are unaffected.
 */
function remotePushUnavailable(): boolean {
  return (
    Platform.OS === 'android' &&
    Constants.executionEnvironment === ExecutionEnvironment.StoreClient
  );
}

const deviceSteps: PushSteps = {
  available:         () => Device.isDevice && !remotePushUnavailable(),
  ensureChannel:     ensureAndroidChannel,
  permissionStatus:  async () => (await Notifications.getPermissionsAsync()).status,
  requestPermission: async () => (await Notifications.requestPermissionsAsync()).status,
  token: async () => {
    const projectId = easProjectId();
    const tokenData = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    return tokenData.data;
  },
};

/**
 * Asks for notification permission (if not yet decided) and returns the Expo
 * push token, or null when push is off, on simulators/emulators or when
 * permission is denied.
 */
export function registerForPushNotifications(): Promise<string | null> {
  return registerPush(PUSH_ENABLED, deviceSteps);
}

/**
 * Log-out cleanup, whatever the build flag: when notification permission is
 * already granted, looks up this device's Expo push token (waiting at most
 * `lookupLimitMs`) and passes it to `unregister`. Never prompts, never throws.
 */
export function forgetPushTokenAtLogOut(
  unregister: (token: string) => Promise<void>,
  lookupLimitMs: number,
): Promise<void> {
  return forgetPushToken(deviceSteps, unregister, (lookup) => withTimeout(lookup, lookupLimitMs));
}
