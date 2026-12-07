/**
 * Public sign-up on the web app follows NEXT_PUBLIC_ALLOW_PUBLIC_REGISTRATION,
 * which is built in at build time. Only the exact value "true" shows the
 * Register link on the sign-in page and the sign-up form on /register. Unset
 * (production, where the API refuses registration) or any other value shows the
 * mobile app's words instead, and /register links back to sign in.
 */
import { render, screen } from '@testing-library/react';

jest.mock('@/lib/api', () => {
  class ApiError extends Error {}
  return { ApiError, authApi: { login: jest.fn(), register: jest.fn() } };
});

import LoginPage from '@/app/(auth)/login/page';
import RegisterPage from '@/app/(auth)/register/page';

const FLAG = 'NEXT_PUBLIC_ALLOW_PUBLIC_REGISTRATION';
const MESSAGE = 'Contact your company administrator to create an account.';
const saved = process.env[FLAG];

function setFlag(value: string | undefined) {
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
}

afterAll(() => setFlag(saved));

const OFF_VALUES: Array<[string, string | undefined]> = [
  ['unset', undefined],
  ['empty', ''],
  ['"false"', 'false'],
  ['"TRUE"', 'TRUE'],
  ['"1"', '1'],
  ['" true"', ' true'],
];

describe.each(OFF_VALUES)('registration off (%s)', (_label, value) => {
  beforeEach(() => setFlag(value));

  it('sign-in page shows the administrator message and no Register link', () => {
    render(<LoginPage />);
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Register' })).not.toBeInTheDocument();
    expect(document.querySelector('a[href="/register"]')).toBeNull();
  });

  it('register page shows the message and a link back to sign in instead of the form', () => {
    render(<RegisterPage />);
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('button', { name: 'Create account' })).not.toBeInTheDocument();
    expect(document.querySelector('form')).toBeNull();
  });
});

describe('registration on ("true")', () => {
  beforeEach(() => setFlag('true'));

  it('sign-in page links to /register', () => {
    render(<LoginPage />);
    expect(screen.getByRole('link', { name: 'Register' })).toHaveAttribute('href', '/register');
    expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
  });

  it('register page shows the sign-up form', () => {
    render(<RegisterPage />);
    expect(screen.getByRole('button', { name: 'Create account' })).toBeInTheDocument();
    expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
  });
});
