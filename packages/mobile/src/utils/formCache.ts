/**
 * Device binding of ./formCacheCore: one file in the app's document
 * directory, removed at log-out by clearLocalCompanyData (src/utils/localData.ts).
 */
import * as FileSystem from 'expo-file-system/legacy';
import { useAuthStore } from '../store/auth.store';
import type { JobSite, Project, Worker } from '../types';
import { createFileStorage, storedListMayBeOffered } from './offlineQueueCore';
import { createFormCache, describeAge, type Kept } from './formCacheCore';
import { FORM_CACHE_FILE } from './localData';

/** What the offline forms keep and show of a worker, a project and a site. */
export type WorkerOption = Kept<Worker, 'worker'>;
export type ProjectOption = Kept<Project, 'project'>;
export type SiteOption = Kept<JobSite, 'site'>;

export const formCache = createFormCache({
  storage: createFileStorage({
    exists: async (path) => (await FileSystem.getInfoAsync(path)).exists,
    read:   (path) => FileSystem.readAsStringAsync(path),
    write:  (path, contents) => FileSystem.writeAsStringAsync(path, contents),
    move:   (from, to) => FileSystem.moveAsync({ from, to }),
  }, (FileSystem.documentDirectory ?? '') + FORM_CACHE_FILE, Date.now),
  now: Date.now,
  currentUserId: () => useAuthStore.getState().user?.id ?? null,
  // Only when the server could not be reached or could not answer.
  offerStoredAfter: storedListMayBeOffered,
});

// clearAuth deletes the file and then signs the user out. A list whose save
// was under way at that moment would be written back; clearing once the user
// is signed out (after any save in progress) removes it.
useAuthStore.subscribe((state, prev) => {
  if (prev.user && !state.user) void formCache.clear().catch(() => undefined);
});

/** Line for a form that shows a stored list, or null when the list is fresh. */
export function offlineListNote(savedAt: string | null): string | null {
  return savedAt ? `Offline: list from ${describeAge(savedAt, Date.now())}` : null;
}
