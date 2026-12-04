/**
 * Device binding of ./formCacheCore: one file in the app's document
 * directory, removed at log-out by clearLocalCompanyData (src/utils/localData.ts).
 */
import * as FileSystem from 'expo-file-system/legacy';
import { useAuthStore } from '../store/auth.store';
import { createFileStorage } from './offlineQueueCore';
import { createFormCache, describeAge } from './formCacheCore';
import { FORM_CACHE_FILE } from './localData';

export const formCache = createFormCache({
  storage: createFileStorage({
    exists: async (path) => (await FileSystem.getInfoAsync(path)).exists,
    read:   (path) => FileSystem.readAsStringAsync(path),
    write:  (path, contents) => FileSystem.writeAsStringAsync(path, contents),
    move:   (from, to) => FileSystem.moveAsync({ from, to }),
  }, (FileSystem.documentDirectory ?? '') + FORM_CACHE_FILE, Date.now),
  now: Date.now,
  currentUserId: () => useAuthStore.getState().user?.id ?? null,
});

/** Line for a form that shows a stored list, or null when the list is fresh. */
export function offlineListNote(savedAt: string | null): string | null {
  return savedAt ? `Offline: list from ${describeAge(savedAt, Date.now())}` : null;
}
