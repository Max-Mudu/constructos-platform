'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useCallback,
  useState,
  ReactNode,
} from 'react';
import { useAuthStore } from '@/store/auth.store';

// ─── Types ────────────────────────────────────────────────────────────────────

export type SSEStatus = 'connecting' | 'connected' | 'disconnected';

type Handler = (payload: Record<string, unknown>) => void;

interface SSEContextValue {
  status: SSEStatus;
  subscribe: (eventType: string, handler: Handler) => () => void;
}

// ─── Context ──────────────────────────────────────────────────────────────────

const SSEContext = createContext<SSEContextValue | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

const RECONNECT_DELAY_MS     = 5_000;  // first retry; doubles after each failure
const RECONNECT_DELAY_MAX_MS = 60_000;
const MAX_RECONNECT_ATTEMPTS = 10; // stop retrying after this many failures

/** Delay before retry number `attempt` (1-based), plus up to half again so tabs spread out. */
function reconnectDelay(attempt: number): number {
  const base = Math.min(RECONNECT_DELAY_MS * 2 ** (attempt - 1), RECONNECT_DELAY_MAX_MS);
  return base + Math.random() * base * 0.5;
}

/**
 * Live updates for the user who is signed in when the provider mounts.
 *
 * The provider never refreshes the session. When the server refuses its access
 * token it stays disconnected, without retrying that token, until an ordinary
 * request has put a new token for the same user in the auth store. If the store
 * gets a different user, the stream closes and this provider does not connect
 * again: the screen still belongs to the first user.
 */
export function SSEProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SSEStatus>('connecting');

  // Map of eventType → Set of handlers
  const listenersRef      = useRef<Map<string, Set<Handler>>>(new Map());
  const esRef             = useRef<EventSource | null>(null);
  const timerRef          = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef         = useRef(true); // false when component unmounts
  const reconnectCountRef = useRef(0);    // resets to 0 on successful connection
  const ownerRef          = useRef<string | null>(null); // the user this provider serves
  const refusedTokenRef   = useRef<string | null>(null); // never sent again
  const stoppedRef        = useRef(false); // switched off, or another user signed in

  const connect = useCallback(() => {
    const { accessToken: token, user } = useAuthStore.getState();
    if (!token || !user || !activeRef.current || stoppedRef.current) return;
    if (esRef.current || token === refusedTokenRef.current) return;
    ownerRef.current ??= user.id;
    if (user.id !== ownerRef.current) return;

    setStatus('connecting');

    const url = `/api/v1/events?token=${encodeURIComponent(token)}`;
    const es   = new EventSource(url);
    esRef.current = es;

    es.addEventListener('connected', () => {
      reconnectCountRef.current = 0; // reset retry counter on successful connection
      setStatus('connected');
    });

    es.addEventListener('heartbeat', () => {
      // keep-alive; no action needed
    });

    // Generic dispatcher — fires any event through the listener registry
    const dispatch = (type: string, rawData: string) => {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(rawData) as Record<string, unknown>; } catch { /* ignore */ }
      const handlers = listenersRef.current.get(type);
      if (handlers) {
        handlers.forEach((h) => h(payload));
      }
    };

    // Known event types from the server
    const eventTypes = [
      'notification',
      'invoice_updated',
      'delivery_created',
      'labour_created',
      'instruction_updated',
      'dashboard',
    ];

    eventTypes.forEach((type) => {
      es.addEventListener(type, (e) => dispatch(type, (e as MessageEvent).data));
    });

    es.onerror = () => {
      if (!activeRef.current) return;
      setStatus('disconnected');
      // CLOSED here means the browser failed the connection on the response
      // itself (non-200 status or wrong content type) rather than a dropped
      // stream, which the browser reports while CONNECTING.
      const rejectedByServer = es.readyState === EventSource.CLOSED;
      es.close();
      esRef.current = null;
      // Stop retrying after MAX_RECONNECT_ATTEMPTS — prevents an infinite loop
      // when the server is down or the token is permanently invalid.
      if (reconnectCountRef.current >= MAX_RECONNECT_ATTEMPTS) return;
      reconnectCountRef.current += 1;
      const scheduleRetry = () => {
        timerRef.current = setTimeout(() => {
          if (activeRef.current) connect();
        }, reconnectDelay(reconnectCountRef.current));
      };
      if (!rejectedByServer) {
        scheduleRetry();
        return;
      }
      // EventSource hides the status code. The server checks SSE_ENABLED
      // before reading the token, so a token-less probe answers 404 when live
      // updates are switched off (stop for good) and 401 otherwise. On 401 the
      // refused token is not sent again: wait for an ordinary request to bring a
      // new one (see the store subscription below). Any other answer (429, 5xx,
      // no network) is temporary, so retry later.
      void (async () => {
        let probeStatus = 0;
        try {
          probeStatus = (await fetch('/api/v1/events', { headers: { Accept: 'application/json' } })).status;
        } catch { /* no network: retry later */ }
        if (probeStatus === 404) stoppedRef.current = true;
        if (stoppedRef.current || !activeRef.current) return;
        if (probeStatus === 401) {
          refusedTokenRef.current = token;
          connect(); // does nothing unless a new token arrived meanwhile
          return;
        }
        scheduleRetry();
      })();
    };
  }, []);

  useEffect(() => {
    activeRef.current = true;
    ownerRef.current ??= useAuthStore.getState().user?.id ?? null;

    // Wait a tick so the auth store has time to hydrate on initial render
    const init = setTimeout(connect, 200);

    const unsubscribe = useAuthStore.subscribe((state, prev) => {
      if (state.accessToken === prev.accessToken || ownerRef.current === null) return;
      if (state.user?.id !== ownerRef.current) {
        // Signed out, or another user: nothing more for this screen.
        if (state.user) stoppedRef.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        esRef.current?.close();
        esRef.current = null;
        setStatus('disconnected');
        return;
      }
      // A new token for the same user. An open stream keeps its own until it ends.
      if (esRef.current) return;
      if (timerRef.current) clearTimeout(timerRef.current);
      reconnectCountRef.current = 0;
      connect();
    });

    return () => {
      activeRef.current = false;
      clearTimeout(init);
      unsubscribe();
      if (timerRef.current) clearTimeout(timerRef.current);
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
    };
  }, [connect]);

  const subscribe = useCallback((eventType: string, handler: Handler): (() => void) => {
    const map = listenersRef.current;
    if (!map.has(eventType)) map.set(eventType, new Set());
    map.get(eventType)!.add(handler);

    return () => {
      map.get(eventType)?.delete(handler);
    };
  }, []);

  return (
    <SSEContext.Provider value={{ status, subscribe }}>
      {children}
    </SSEContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useSSE(): SSEContextValue {
  const ctx = useContext(SSEContext);
  if (!ctx) throw new Error('useSSE must be used within SSEProvider');
  return ctx;
}
