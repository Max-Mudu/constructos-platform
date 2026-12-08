/**
 * A suspended company: the API answers its users with 403 COMPANY_SUSPENDED.
 * The web app then ends the session as signing out does (memory, stored
 * token and user, unsaved daily-notes backups, and one best-effort sign-out
 * request to the server, whose answer changes nothing), goes to the sign-in
 * page and says why, whether the answer came to a request, to its token
 * refresh or to the startup refresh. A sign-in attempt shows the same
 * message and leaves any session of the tab alone. The daily report (photo
 * upload included), team and project/site clients and the report download do
 * the same, and the daily report error view says it too.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockSearch = jest.fn(() => new URLSearchParams());
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/projects',
  useSearchParams: () => mockSearch(),
}));

import { AuthBootstrap } from '@/components/AuthBootstrap';
import { AuthGuard } from '@/components/AuthGuard';
import LoginPage from '@/app/(auth)/login/page';
import { authApi, configureApiClient, reportApi } from '@/lib/api';
import { dailyReportApi, DailyReportApiError } from '@/lib/daily-report-api';
import { teamApi } from '@/lib/team-api';
import { siteAdminApi } from '@/lib/projects-admin-api';
import { describeError } from '@/components/daily/report-errors';
import { COMPANY_SUSPENDED_MESSAGE, signOutSuspendedSession } from '@/lib/company-suspended';
import { DAILY_NOTES_PREFIX } from '@/lib/daily-notes-storage';
import { getAccessToken, TOKEN_KEY, USER_KEY, useAuthStore } from '@/store/auth.store';
import type { AuthUser } from '@/lib/types';

/** The expected wording, spelled out here rather than read from the code. */
const MESSAGE = "Your company's access is suspended. Contact your company administrator or ConstructOS support.";
const SERVER_TEXT = 'This company account is suspended. Please contact support.';
const LOGOUT = '/api/v1/auth/logout';

const user = {
  id: 'u1', email: 'pm@test.com', firstName: 'P', lastName: 'M', role: 'project_manager',
  companyId: 'c1', currency: 'KES', canViewFinance: false, defaultProjectId: null, defaultSiteId: null,
} as unknown as AuthUser;

function json(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}
const suspended = () => json(403, { error: SERVER_TEXT, code: 'COMPANY_SUSPENDED' });
const loggedOut = () => json(200, { message: 'Logged out successfully' });

let calls: string[] = [];
let inits: Array<RequestInit | undefined> = [];
const realFetch = global.fetch;

/** fetch answering by path suffix (query strings ignored), in order, recording each path and its options. */
function answer(routes: Record<string, Array<() => Response>>): void {
  global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).split('?')[0];
    calls.push(path);
    inits.push(init);
    const key = Object.keys(routes).find((k) => path.endsWith(k));
    const next = key ? routes[key].shift() : undefined;
    if (!next) throw new Error(`unexpected request ${path}`);
    return next();
  }) as typeof fetch;
}

/** Lets the fire-and-forget sign-out request settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Exactly one sign-out request, sent as signing out does: the tab's access token and the cookie. */
function expectOneSignOut(token = 'access-token'): void {
  const sent = calls.flatMap((path, i) => (path === LOGOUT ? [inits[i]] : []));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ method: 'POST', credentials: 'include', headers: { Authorization: `Bearer ${token}` } });
}

const onUnauthorized = jest.fn();
function wireClient(): void {
  configureApiClient(
    getAccessToken,
    onUnauthorized,
    (u, t) => useAuthStore.getState().setAuth(u, t),
    () => useAuthStore.getState().suspendSession(),
  );
}

function signedIn(): void {
  useAuthStore.getState().setAuth(user, 'access-token');
  localStorage.setItem(`${DAILY_NOTES_PREFIX}report-1`, 'unsaved site notes');
}

function expectSuspendedState(): void {
  const s = useAuthStore.getState();
  expect(s.user).toBeNull();
  expect(s.accessToken).toBeNull();
  expect(s.companySuspended).toBe(true);
  expect(s.sessionExpired).toBe(false);
  expect(s.isHydrated).toBe(true);
  expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  expect(localStorage.getItem(USER_KEY)).toBeNull();
  expect(localStorage.getItem(`${DAILY_NOTES_PREFIX}report-1`)).toBeNull();
}

beforeEach(() => {
  calls = [];
  inits = [];
  localStorage.clear();
  onUnauthorized.mockReset();
  mockReplace.mockReset();
  mockPush.mockReset();
  mockSearch.mockImplementation(() => new URLSearchParams());
  useAuthStore.setState({
    user: null, accessToken: null, isBootstrapping: true, isHydrated: false, sessionExpired: false, companySuspended: false,
  });
  wireClient();
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('the message', () => {
  it('is the expected wording', () => {
    expect(COMPANY_SUSPENDED_MESSAGE).toBe(MESSAGE);
  });
});

describe('API client', () => {
  it('a request answered COMPANY_SUSPENDED ends the session, signs it out on the server once and says why, without a refresh', async () => {
    signedIn();
    answer({ '/auth/me': [suspended], '/auth/logout': [loggedOut] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(calls).toEqual(['/api/v1/auth/me', LOGOUT]);
    expectOneSignOut();
  });

  it('a 401 whose refresh is answered COMPANY_SUSPENDED ends the session the same way, not as expired, and is not retried', async () => {
    signedIn();
    answer({
      '/auth/me': [() => json(401, { error: 'expired', code: 'UNAUTHORIZED' })],
      '/auth/refresh': [suspended],
      '/auth/logout': [() => json(401, { code: 'UNAUTHORIZED' })],
    });

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    await settle();
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    // The sign-out carries the token the tab held; its refusal changes nothing.
    expect(calls).toEqual(['/api/v1/auth/me', '/api/v1/auth/refresh', LOGOUT]);
    expectOneSignOut();
  });

  it('two requests answered COMPANY_SUSPENDED at the same time sign the session out once', async () => {
    signedIn();
    answer({ '/auth/me': [suspended, suspended], '/auth/logout': [loggedOut] });

    const results = await Promise.allSettled([authApi.me(), authApi.me()]);
    for (const r of results) {
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'COMPANY_SUSPENDED', message: MESSAGE } });
    }
    await settle();
    expectSuspendedState();
    expect(calls).toEqual(['/api/v1/auth/me', '/api/v1/auth/me', LOGOUT]);
    expectOneSignOut();
  });

  it.each([
    ['401', () => json(401, { error: 'Invalid or expired token', code: 'UNAUTHORIZED' })],
    ['403 COMPANY_SUSPENDED', suspended],
  ])('the sign-out answered %s starts no refresh and no second sign-out', async (_name, logoutAnswer) => {
    signedIn();
    answer({ '/auth/me': [suspended], '/auth/logout': [logoutAnswer] });

    await expect(authApi.me()).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    await settle();
    await settle();
    expect(calls).toEqual(['/api/v1/auth/me', LOGOUT]);
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it.each([
    ['answered 500', () => answer({ '/auth/me': [suspended], '/auth/logout': [() => json(500, { error: 'boom' })] })],
    ['without a connection', () => answer({ '/auth/me': [suspended], '/auth/logout': [() => { throw new TypeError('Failed to fetch'); }] })],
    ['when fetch throws before sending', () => {
      global.fetch = jest.fn((url: RequestInfo | URL) => {
        const path = String(url).split('?')[0];
        calls.push(path);
        if (path === LOGOUT) throw new TypeError('refused before sending');
        return Promise.resolve(suspended());
      }) as typeof fetch;
    }],
  ])('a sign-out that fails (%s) still ends the session and leads to the sign-in page with the reason', async (_name, wire) => {
    signedIn();
    wire();

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    await settle();
    expectSuspendedState();
    expect(calls).toEqual(['/api/v1/auth/me', LOGOUT]);

    render(<AuthGuard><div>Projects page</div></AuthGuard>);
    expect(mockReplace).toHaveBeenCalledWith('/login?reason=suspended&next=%2Fprojects');
    expect(screen.queryByText('Projects page')).toBeNull();
  });

  it('the sign-out request is sent as signing out does and always ends quietly', async () => {
    const outcomes: Array<() => unknown> = [
      () => Promise.resolve(loggedOut()),
      () => Promise.resolve(json(500, {})),
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => { throw new TypeError('refused before sending'); },
    ];
    for (const outcome of outcomes) {
      const fetchMock = jest.fn(outcome);
      global.fetch = fetchMock as unknown as typeof fetch;
      await expect(signOutSuspendedSession('tok-1')).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(LOGOUT, {
        method: 'POST', headers: { Authorization: 'Bearer tok-1' }, credentials: 'include', keepalive: true,
      });
    }
    // No fetch at all.
    (global as { fetch?: typeof fetch }).fetch = undefined;
    await expect(signOutSuspendedSession('tok-1')).resolves.toBeUndefined();
  });

  it('control: a refresh answered 401 still ends the session as expired', async () => {
    signedIn();
    answer({ '/auth/me': [() => json(401, { code: 'UNAUTHORIZED' })], '/auth/refresh': [() => json(401, { code: 'UNAUTHORIZED' })] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().companySuspended).toBe(false);
  });

  it('control: another 403 leaves the session alone', async () => {
    signedIn();
    answer({ '/auth/me': [() => json(403, { error: 'Not allowed', code: 'FORBIDDEN' })] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(useAuthStore.getState().user).toEqual(user);
    expect(useAuthStore.getState().companySuspended).toBe(false);
  });

  it('a report download answered COMPANY_SUSPENDED ends the session', async () => {
    signedIn();
    answer({ '/reports/labour': [suspended], '/auth/logout': [loggedOut] });

    await expect(reportApi.download('labour', 'csv')).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expectOneSignOut();
  });

  it('the team and project/site clients end the session too', async () => {
    signedIn();
    answer({ '/companies/me/users': [suspended], '/auth/logout': [loggedOut] });
    await expect(teamApi.list()).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expectOneSignOut();

    signedIn();
    calls = [];
    inits = [];
    answer({ '/sites/s1': [suspended], '/auth/logout': [loggedOut] });
    await expect(siteAdminApi.update('p1', 's1', { name: 'Yard' })).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expectOneSignOut();
  });

  it.each([
    ['team', '/companies/me/users', () => teamApi.list()],
    ['project/site', '/projects/p1/sites/s1', () => siteAdminApi.update('p1', 's1', { name: 'Yard' })],
  ])('the %s client: a refresh answered COMPANY_SUSPENDED gives that error, never "session expired"', async (_name, path, call) => {
    signedIn();
    answer({
      [path]: [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/me': [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/refresh': [suspended],
      '/auth/logout': [loggedOut],
    });

    await expect(call()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(calls).toEqual([`/api/v1${path}`, '/api/v1/auth/me', '/api/v1/auth/refresh', LOGOUT]);
  });

  it('a sign-in answered COMPANY_SUSPENDED in a tab that still holds a session leaves that session alone', async () => {
    signedIn();
    answer({ '/auth/login': [suspended] });

    await expect(authApi.login('other@test.com', 'TestPass1')).rejects.toMatchObject({
      status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE,
    });
    await settle();
    const s = useAuthStore.getState();
    expect(s.user).toEqual(user);
    expect(s.accessToken).toBe('access-token');
    expect(s.companySuspended).toBe(false);
    expect(localStorage.getItem(TOKEN_KEY)).toBe('access-token');
    expect(calls).toEqual(['/api/v1/auth/login']); // no sign-out, no refresh
  });

  it('a session expiry noticed afterwards keeps the reason; signing in again clears it', () => {
    signedIn();
    useAuthStore.getState().suspendSession();
    useAuthStore.getState().expireSession();
    expect(useAuthStore.getState().companySuspended).toBe(true);
    expect(useAuthStore.getState().sessionExpired).toBe(false);

    useAuthStore.getState().setAuth(user, 'new-token');
    expect(useAuthStore.getState().companySuspended).toBe(false);
    useAuthStore.getState().suspendSession();
    useAuthStore.getState().clearAuth();
    expect(useAuthStore.getState().companySuspended).toBe(false);
  });
});

describe('startup and the sign-in page', () => {
  it('the startup refresh answered COMPANY_SUSPENDED leaves the suspended state, not a plain sign-out', async () => {
    answer({ '/auth/refresh': [suspended] });
    render(<AuthBootstrap />);

    await waitFor(() => expect(useAuthStore.getState().isHydrated).toBe(true));
    expect(useAuthStore.getState().companySuspended).toBe(true);
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
    await settle();
    // The tab held no access token, so there is no sign-out request to send.
    expect(calls).toEqual(['/api/v1/auth/refresh']);
  });

  it('AuthGuard sends a suspended session to the sign-in page with the reason', () => {
    useAuthStore.setState({ user: null, accessToken: null, isBootstrapping: false, isHydrated: true, companySuspended: true });
    render(<AuthGuard><div>Projects page</div></AuthGuard>);

    expect(mockReplace).toHaveBeenCalledWith('/login?reason=suspended&next=%2Fprojects');
    expect(screen.queryByText('Projects page')).toBeNull();
  });

  it('the sign-in page says why when sent there for a suspension', () => {
    mockSearch.mockImplementation(() => new URLSearchParams('reason=suspended&next=%2Fprojects'));
    render(<LoginPage />);

    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it('a sign-in attempt answered COMPANY_SUSPENDED shows the message, not the server\'s text', async () => {
    answer({ '/auth/login': [suspended] });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pm@test.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'TestPass1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(SERVER_TEXT)).toBeNull();
    expect(calls).toEqual(['/api/v1/auth/login']);
    expect(mockPush).not.toHaveBeenCalled();
    // There was no session to end.
    expect(useAuthStore.getState().companySuspended).toBe(false);
  });
});

describe('daily report', () => {
  it('the error view says the company\'s access is suspended, also for an AI draft', () => {
    const err = new DailyReportApiError(403, 'COMPANY_SUSPENDED', SERVER_TEXT);
    for (const view of [describeError(err), describeError(err, 'extract')]) {
      expect(view).toEqual({
        code: 'COMPANY_SUSPENDED', title: 'Company access suspended', message: MESSAGE, retryable: false, ai: false,
      });
    }
  });

  it('a call answered COMPANY_SUSPENDED ends the session', async () => {
    signedIn();
    answer({ '/daily-reports': [suspended], '/auth/logout': [loggedOut] });

    await expect(dailyReportApi.list('p1', 's1')).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expectOneSignOut();
  });

  it('a refresh answered COMPANY_SUSPENDED gives that error, never "session expired"', async () => {
    signedIn();
    answer({
      '/daily-reports': [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/me': [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/refresh': [suspended],
      '/auth/logout': [loggedOut],
    });

    await expect(dailyReportApi.list('p1', 's1')).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expectOneSignOut();
  });

  describe('photo upload', () => {
    /** The upload uses XMLHttpRequest (for its progress): each send gets the next answer. */
    class FakeXhr {
      static answers: Array<{ status: number; body: unknown }> = [];
      static sent: string[] = [];
      status = 0;
      responseText = '';
      withCredentials = false;
      timeout = 0;
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private url = '';
      open(_method: string, url: string): void { this.url = url; }
      setRequestHeader(): void { /* not needed here */ }
      send(): void {
        FakeXhr.sent.push(this.url);
        const next = FakeXhr.answers.shift();
        if (!next) throw new Error(`unexpected upload ${this.url}`);
        this.status = next.status;
        this.responseText = JSON.stringify(next.body);
        setTimeout(() => this.onload?.(), 0);
      }
    }
    const realXhr = global.XMLHttpRequest;
    const photo = () => new File(['jpeg'], 'site.jpg', { type: 'image/jpeg' });

    beforeEach(() => {
      FakeXhr.answers = [];
      FakeXhr.sent = [];
      global.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    });
    afterEach(() => { global.XMLHttpRequest = realXhr; });

    it('an upload answered COMPANY_SUSPENDED ends the session and says why', async () => {
      signedIn();
      answer({ '/auth/logout': [loggedOut] });
      FakeXhr.answers.push({ status: 403, body: { error: SERVER_TEXT, code: 'COMPANY_SUSPENDED' } });

      await expect(dailyReportApi.uploadPhoto('p1', 's1', 'r1', photo())).rejects.toMatchObject({
        status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE,
      });
      expectSuspendedState();
      expect(FakeXhr.sent).toHaveLength(1);
      expectOneSignOut();
    });

    it('an upload whose refresh is answered COMPANY_SUSPENDED gives that error and is not sent again', async () => {
      signedIn();
      answer({
        '/auth/me': [() => json(401, { code: 'UNAUTHORIZED' })],
        '/auth/refresh': [suspended],
        '/auth/logout': [loggedOut],
      });
      FakeXhr.answers.push({ status: 401, body: { error: 'Invalid or expired token', code: 'UNAUTHORIZED' } });

      await expect(dailyReportApi.uploadPhoto('p1', 's1', 'r1', photo())).rejects.toMatchObject({
        status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE,
      });
      expectSuspendedState();
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(FakeXhr.sent).toHaveLength(1);
      expectOneSignOut();
    });
  });
});
