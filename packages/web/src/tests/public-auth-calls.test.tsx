/**
 * Public auth calls (sign-in, registration, forgot and reset password) are
 * made without a session: a 401 from them means wrong credentials or an
 * unusable link, not an expired session. They never start a token refresh
 * and never end the session (onUnauthorized), so the page shows the server's
 * message. Calls made with the session still refresh once on a 401, signing
 * out included.
 */
import { fireEvent, render, screen } from '@testing-library/react';

const mockReplace = jest.fn();
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/login',
  useSearchParams: () => new URLSearchParams(),
}));

import LoginPage from '@/app/(auth)/login/page';
import { authApi, configureApiClient } from '@/lib/api';
import { getAccessToken, useAuthStore } from '@/store/auth.store';
import type { AuthUser } from '@/lib/types';

const SERVER_TEXT = 'Invalid email or password';

const user = {
  id: 'u1', email: 'pm@test.com', firstName: 'P', lastName: 'M', role: 'project_manager',
  companyId: 'c1', currency: 'KES', canViewFinance: false, defaultProjectId: null, defaultSiteId: null,
} as unknown as AuthUser;

function json(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}
const refused = () => json(401, { error: SERVER_TEXT, code: 'UNAUTHORIZED' });
/** A refresh cookie that still works: the refresh would succeed. */
const refreshed = () => json(200, { accessToken: 'cookie-session-token', user });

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

beforeEach(() => {
  calls = [];
  localStorage.clear();
  onUnauthorized.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  useAuthStore.setState({
    user: null, accessToken: null, isBootstrapping: false, isHydrated: true, sessionExpired: false, companySuspended: false,
  });
  configureApiClient(getAccessToken, onUnauthorized, (u, t) => useAuthStore.getState().setAuth(u, t));
});

afterEach(() => {
  global.fetch = realFetch;
});

function expectUntouched(): void {
  expect(onUnauthorized).not.toHaveBeenCalled();
  const s = useAuthStore.getState();
  expect(s.user).toBeNull();
  expect(s.accessToken).toBeNull();
  expect(s.sessionExpired).toBe(false);
}

describe('public auth calls answered 401', () => {
  const cases: Array<[string, string, () => Promise<unknown>]> = [
    ['sign-in', '/auth/login', () => authApi.login('pm@test.com', 'WrongPass1')],
    ['registration', '/auth/register', () => authApi.register({
      email: 'new@test.com', password: 'TestPass1', firstName: 'N', lastName: 'U', companyName: 'New Co',
    })],
    ['forgot password', '/auth/forgot-password', () => authApi.forgotPassword('pm@test.com')],
    ['reset password', '/auth/reset-password', () => authApi.resetPassword('unusable-link', 'NewPass123!')],
  ];

  for (const [name, path, call] of cases) {
    it(`${name}: no token refresh, the session is not ended, and the error keeps the server's message`, async () => {
      // Signed out: a refresh would be refused too.
      answer({ [path]: [refused], '/auth/refresh': [() => json(401, { code: 'UNAUTHORIZED' })] });

      await expect(call()).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED', message: SERVER_TEXT });
      expect(calls).toEqual([`/api/v1${path}`]);
      expectUntouched();
    });
  }

  it('sign-in: a refresh cookie left in the browser is not used, and nothing is signed in', async () => {
    answer({ '/auth/login': [refused, refused], '/auth/refresh': [refreshed] });

    await expect(authApi.login('pm@test.com', 'WrongPass1')).rejects.toMatchObject({ status: 401, message: SERVER_TEXT });
    expect(calls).toEqual(['/api/v1/auth/login']);
    expectUntouched();
  });

  it('the sign-in page shows the server\'s message for a wrong password, not "Session expired"', async () => {
    answer({ '/auth/login': [refused], '/auth/refresh': [() => json(401, { code: 'UNAUTHORIZED' })] });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pm@test.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'WrongPass1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText(SERVER_TEXT)).toBeInTheDocument();
    expect(screen.queryByText('Session expired')).toBeNull();
    expect(calls).toEqual(['/api/v1/auth/login']);
    expect(mockPush).not.toHaveBeenCalled();
    expectUntouched();
  });
});

describe('calls made with the session (controls)', () => {
  it('a 401 is refreshed once and the call is sent again', async () => {
    useAuthStore.getState().setAuth(user, 'expired-token');
    answer({ '/auth/me': [refused, () => json(200, { user })], '/auth/refresh': [refreshed] });

    await expect(authApi.me()).resolves.toEqual({ user });
    expect(calls).toEqual(['/api/v1/auth/me', '/api/v1/auth/refresh', '/api/v1/auth/me']);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('signing out with an expired access token refreshes first, so the sign-out reaches the server', async () => {
    useAuthStore.getState().setAuth(user, 'expired-token');
    answer({ '/auth/logout': [refused, () => json(200, { message: 'Logged out' })], '/auth/refresh': [refreshed] });

    await expect(authApi.logout()).resolves.toEqual({ message: 'Logged out' });
    expect(calls).toEqual(['/api/v1/auth/logout', '/api/v1/auth/refresh', '/api/v1/auth/logout']);
  });

  it('a refresh that is refused ends the session as expired', async () => {
    useAuthStore.getState().setAuth(user, 'expired-token');
    answer({ '/auth/me': [refused], '/auth/refresh': [() => json(401, { code: 'UNAUTHORIZED' })] });

    await expect(authApi.me()).rejects.toMatchObject({ status: 401, message: 'Session expired' });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
