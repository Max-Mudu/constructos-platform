/**
 * A suspended company: the API answers its users with 403 COMPANY_SUSPENDED.
 * The web app then clears the session as on sign-out (memory, stored token
 * and user, unsaved daily-notes backups), goes to the sign-in page and says
 * why, whether the answer came to a request, to its token refresh or to the
 * startup refresh. A sign-in attempt shows the same message. The daily
 * report, team and project/site clients and the report download do the same,
 * and the daily report error view says it too.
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
import { COMPANY_SUSPENDED_MESSAGE } from '@/lib/company-suspended';
import { DAILY_NOTES_PREFIX } from '@/lib/daily-notes-storage';
import { getAccessToken, TOKEN_KEY, USER_KEY, useAuthStore } from '@/store/auth.store';
import type { AuthUser } from '@/lib/types';

/** The owner's wording, spelled out here rather than read from the code. */
const MESSAGE = "Your company's access is suspended. Contact your company administrator or ConstructOS support.";
const SERVER_TEXT = 'This company account is suspended. Please contact support.';

const user = {
  id: 'u1', email: 'pm@test.com', firstName: 'P', lastName: 'M', role: 'project_manager',
  companyId: 'c1', currency: 'KES', canViewFinance: false, defaultProjectId: null, defaultSiteId: null,
} as unknown as AuthUser;

function json(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}
const suspended = () => json(403, { error: SERVER_TEXT, code: 'COMPANY_SUSPENDED' });

let calls: string[] = [];
const realFetch = global.fetch;

/** fetch answering by path suffix (query strings ignored), in order, recording each path. */
function answer(routes: Record<string, Array<() => Response>>): void {
  global.fetch = jest.fn(async (url: RequestInfo | URL) => {
    const path = String(url).split('?')[0];
    calls.push(path);
    const key = Object.keys(routes).find((k) => path.endsWith(k));
    const next = key ? routes[key].shift() : undefined;
    if (!next) throw new Error(`unexpected request ${path}`);
    return next();
  }) as typeof fetch;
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
  it('is the owner\'s wording', () => {
    expect(COMPANY_SUSPENDED_MESSAGE).toBe(MESSAGE);
  });
});

describe('API client', () => {
  it('a request answered COMPANY_SUSPENDED ends the session and says why, without a refresh', async () => {
    signedIn();
    answer({ '/auth/me': [suspended] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(calls).toEqual(['/api/v1/auth/me']);
  });

  it('a 401 whose refresh is answered COMPANY_SUSPENDED ends the session the same way, not as expired, and is not retried', async () => {
    signedIn();
    answer({ '/auth/me': [() => json(401, { error: 'expired', code: 'UNAUTHORIZED' })], '/auth/refresh': [suspended] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(calls).toEqual(['/api/v1/auth/me', '/api/v1/auth/refresh']);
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
    answer({ '/reports/labour': [suspended] });

    await expect(reportApi.download('labour', 'csv')).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
  });

  it('the team and project/site clients end the session too', async () => {
    signedIn();
    answer({ '/companies/me/users': [suspended] });
    await expect(teamApi.list()).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();

    signedIn();
    answer({ '/sites/s1': [suspended] });
    await expect(siteAdminApi.update('p1', 's1', { name: 'Yard' })).rejects.toMatchObject({ code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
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
    answer({ '/daily-reports': [suspended] });

    await expect(dailyReportApi.list('p1', 's1')).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
  });

  it('a refresh answered COMPANY_SUSPENDED gives that error, never "session expired"', async () => {
    signedIn();
    answer({
      '/daily-reports': [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/me': [() => json(401, { code: 'UNAUTHORIZED' })],
      '/auth/refresh': [suspended],
    });

    await expect(dailyReportApi.list('p1', 's1')).rejects.toMatchObject({ status: 403, code: 'COMPANY_SUSPENDED', message: MESSAGE });
    expectSuspendedState();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
