'use client';

/**
 * Data-minimisation setting (API: SENSITIVE_DATA_FIELDS). The API reports it
 * on GET /companies/me as `sensitiveDataFields`. While it is 'disabled' the
 * forms hide the emergency contact inputs and adding safety incidents, and
 * show a short notice by free-text fields; the API refuses new values either
 * way. Until the answer arrives, or when it fails or is missing, the forms
 * behave as 'disabled'.
 */
import { useEffect, useState } from 'react';
import { companyApi } from './api';

export type SensitiveDataFields = 'disabled' | 'enabled';

export const HEALTH_NOTICE = 'Do not enter health or family information.';
export const PHOTO_NOTICE = 'Do not upload photos of injuries or medical documents.';

const FRESH_MS = 60_000;
let cached: { value: SensitiveDataFields; at: number } | null = null;
let inflight: Promise<SensitiveDataFields> | null = null;

/** The current setting; never throws. A failed or unclear answer is 'disabled' and is not cached. */
export function loadSensitiveDataFields(): Promise<SensitiveDataFields> {
  if (cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.value);
  if (inflight) return inflight;
  const ask = async (): Promise<SensitiveDataFields> => {
    try {
      const value: unknown = (await companyApi.get()).sensitiveDataFields;
      if (value === 'enabled' || value === 'disabled') {
        cached = { value, at: Date.now() };
        return value;
      }
      return 'disabled';
    } catch {
      return 'disabled';
    }
  };
  // .finally runs after this assignment even when ask() settles at once.
  const pending = ask().finally(() => { if (inflight === pending) inflight = null; });
  inflight = pending;
  return pending;
}

/** For tests: forget the cached answer. */
export function resetSensitiveDataFieldsCache(): void {
  cached = null;
  inflight = null;
}

/** True only once the API has said 'enabled'. */
export function useSensitiveFieldsEnabled(): boolean {
  const [enabled, setEnabled] = useState(
    () => cached !== null && cached.value === 'enabled' && Date.now() - cached.at < FRESH_MS,
  );
  useEffect(() => {
    let live = true;
    void loadSensitiveDataFields().then((value) => {
      if (live) setEnabled(value === 'enabled');
    });
    return () => { live = false; };
  }, []);
  return enabled;
}
