'use client';

import { create } from 'zustand';
import { AuthUser } from '@/lib/types';
import { clearAllDailyNotesBackups } from '@/lib/daily-notes-storage';
import { signOutSuspendedSession } from '@/lib/company-suspended';

// ─── localStorage keys ────────────────────────────────────────────────────────

export const TOKEN_KEY = 'constructos_token';
export const USER_KEY  = 'constructos_user';

function persistToStorage(token: string | null, user: AuthUser | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token && user) {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    }
  } catch { /* private browsing / quota */ }
}

// ─── State ────────────────────────────────────────────────────────────────────

interface AuthState {
  user:             AuthUser | null;
  accessToken:      string | null;
  /** True while the initial bootstrap refresh is in flight. */
  isBootstrapping:  boolean;
  /** True once bootstrap has completed (success or failure). Gate for AuthGuard. */
  isHydrated:       boolean;
  /**
   * Set when a mid-session API call receives 401 and the silent token refresh
   * also fails — i.e. the session has definitively expired.
   * Cleared when auth is successfully set or explicitly cleared.
   */
  sessionExpired:   boolean;
  /**
   * Set when the API answers 403 COMPANY_SUSPENDED to a request or a token
   * refresh: the session ends as on sign-out (suspendSession) and the
   * sign-in page says that the company's access is suspended. A session
   * expiry noticed later (another request still in flight) keeps this reason.
   * Cleared when auth is set or explicitly cleared.
   */
  companySuspended: boolean;

  setAuth:          (user: AuthUser, accessToken: string) => void;
  clearAuth:        () => void;
  expireSession:    () => void;
  suspendSession:   () => void;
  setBootstrapping: (v: boolean) => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user:             null,
  accessToken:      null,
  isBootstrapping:  true,
  isHydrated:       false,
  sessionExpired:   false,
  companySuspended: false,

  setAuth: (user, accessToken) => {
    persistToStorage(accessToken, user);
    set({ user, accessToken, isBootstrapping: false, isHydrated: true, sessionExpired: false, companySuspended: false });
  },

  clearAuth: () => {
    persistToStorage(null, null);
    clearAllDailyNotesBackups(); // shared phones: never leave unsaved site notes behind
    set({ user: null, accessToken: null, isBootstrapping: false, isHydrated: true, sessionExpired: false, companySuspended: false });
  },

  expireSession: () => {
    persistToStorage(null, null);
    clearAllDailyNotesBackups();
    set((s) => ({
      user: null, accessToken: null, isBootstrapping: false, isHydrated: true, sessionExpired: !s.companySuspended,
    }));
  },

  /**
   * Ends the session as signing out does: cleared here (memory, stored token
   * and user, unsaved daily-notes backups), and the server is asked once to
   * end it too (signOutSuspendedSession). Only a session this tab still holds
   * is sent: a second answer of the kind finds none, and the startup refresh
   * has none.
   */
  suspendSession: () => {
    const accessToken = get().accessToken; // read before it is cleared
    persistToStorage(null, null);
    clearAllDailyNotesBackups();
    set({ user: null, accessToken: null, isBootstrapping: false, isHydrated: true, sessionExpired: false, companySuspended: true });
    if (accessToken) void signOutSuspendedSession(accessToken);
  },

  setBootstrapping: (v) =>
    set(v ? { isBootstrapping: true } : { isBootstrapping: false, isHydrated: true }),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Read current token without creating a React subscription. */
export function getAccessToken(): string | null {
  return useAuthStore.getState().accessToken;
}
