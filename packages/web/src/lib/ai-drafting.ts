'use client';

/**
 * Whether AI drafting of daily reports is offered to this company. The API
 * reports it on GET /companies/me as `aiDrafting` ({ available, reason }).
 * The AI panel is shown only once the API has said it is available: until
 * the answer arrives, or when it fails or is unclear, it stays hidden and the
 * report is filled in by hand as usual.
 */
import { useEffect, useState } from 'react';
import { companyApi } from './api';

export type AiUnavailableReason = 'disabled' | 'not_configured' | 'company_not_enabled' | 'paused';

export interface AiDraftingStatus {
  available: boolean;
  reason:    AiUnavailableReason | null;
}

const UNAVAILABLE: AiDraftingStatus = { available: false, reason: null };
const REASONS = new Set<string>(['disabled', 'not_configured', 'company_not_enabled', 'paused']);
const FRESH_MS = 60_000;
let cached: { value: AiDraftingStatus; at: number } | null = null;
let inflight: Promise<AiDraftingStatus> | null = null;

function parse(value: unknown): AiDraftingStatus | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { available?: unknown; reason?: unknown };
  if (v.available === true) return { available: true, reason: null };
  if (v.available === false) {
    return { available: false, reason: typeof v.reason === 'string' && REASONS.has(v.reason) ? v.reason as AiUnavailableReason : null };
  }
  return null;
}

/** The current status; never throws. A failed or unclear answer is "not available" and is not cached. */
export function loadAiDrafting(): Promise<AiDraftingStatus> {
  if (cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.value);
  if (inflight) return inflight;
  const ask = async (): Promise<AiDraftingStatus> => {
    try {
      const value = parse((await companyApi.get()).aiDrafting);
      if (value) {
        cached = { value, at: Date.now() };
        return value;
      }
      return UNAVAILABLE;
    } catch {
      return UNAVAILABLE;
    }
  };
  // .finally runs after this assignment even when ask() settles at once.
  const pending = ask().finally(() => { if (inflight === pending) inflight = null; });
  inflight = pending;
  return pending;
}

/** Forget the cached answer: the next load asks the API again (after an AI_DISABLED or AI_PAUSED reply, and in tests). */
export function resetAiDraftingCache(): void {
  cached = null;
  inflight = null;
}

/** True only once the API has said AI drafting is available. */
export function useAiDraftingAvailable(): boolean {
  const [available, setAvailable] = useState(
    () => cached !== null && cached.value.available && Date.now() - cached.at < FRESH_MS,
  );
  useEffect(() => {
    let live = true;
    void loadAiDrafting().then((value) => {
      if (live) setAvailable(value.available);
    });
    return () => { live = false; };
  }, []);
  return available;
}
