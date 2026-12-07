/**
 * Settings > Pay period: company admins and finance officers see the closed
 * date and close forward; only company admins reopen, with a reason. The API
 * enforces the same rules; these tests cover what the page offers and sends.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = { get: jest.fn(), close: jest.fn(), reopen: jest.fn() };
const mockTeamList = jest.fn();

jest.mock('@/lib/team-api', () => ({
  ...jest.requireActual('@/lib/team-api'),
  teamApi: { list: (...a: unknown[]) => mockTeamList(...a) },
}));

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  }
  return {
    ApiError,
    payPeriodLockApi: {
      get:    (...a: unknown[]) => api.get(...a),
      close:  (...a: unknown[]) => api.close(...a),
      reopen: (...a: unknown[]) => api.reopen(...a),
    },
    companyApi: { get: () => Promise.resolve({ company: { timezone: 'Africa/Nairobi' } }) },
    projectApi: { list: () => Promise.resolve({ projects: [] }) },
    siteApi:    { list: () => Promise.resolve({ sites: [] }) },
    authApi:    { updateDefaults: jest.fn() },
  };
});

import { ApiError } from '@/lib/api';
import type { AuthUser, UserRole } from '@/lib/types';
import { addDays, formatLockDate, latestClosableDate, PayPeriodLock } from '@/lib/pay-period-lock';
import { useAuthStore } from '@/store/auth.store';
import { PayPeriodLockPanel } from '@/components/settings/PayPeriodLockPanel';
import SettingsPage from '@/app/(app)/settings/page';

const yesterday = latestClosableDate('Africa/Nairobi');
const closed    = addDays(yesterday, -10);
const OPEN: PayPeriodLock = { lockedThrough: null, history: [] };
const CLOSED: PayPeriodLock = {
  lockedThrough: closed,
  history: [
    { id: 2, action: 'reopen', lockedThrough: closed, previousLockedThrough: addDays(closed, 3), reason: 'Wrong hours', createdById: 'u1', createdAt: '2026-11-25T10:00:00.000Z' },
    { id: 1, action: 'close',  lockedThrough: addDays(closed, 3), previousLockedThrough: null, reason: null, createdById: 'u2', createdAt: '2026-11-24T10:00:00.000Z' },
  ],
};

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
  mockTeamList.mockReset().mockResolvedValue({ users: [] });
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('latestClosableDate', () => {
  it.each([
    ['2026-11-25T20:59:00.000Z', '2026-11-24', '2026-11-24'],
    ['2026-11-25T21:00:00.000Z', '2026-11-25', '2026-11-24'], // 00:00 EAT
    ['2026-11-25T23:59:00.000Z', '2026-11-25', '2026-11-24'], // 02:59 EAT
    ['2026-11-26T00:00:00.000Z', '2026-11-25', '2026-11-25'],
  ])('at %s it is %s for a Nairobi company and %s for a UTC one', (now, nairobi, utc) => {
    expect(latestClosableDate('Africa/Nairobi', new Date(now))).toBe(nairobi);
    expect(latestClosableDate('UTC', new Date(now))).toBe(utc);
  });
});

describe('PayPeriodLockPanel', () => {
  it('shows the closed date and the history with reasons', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    render(<PayPeriodLockPanel role="finance_officer" userId="u2" />);
    expect(await screen.findByTestId('pay-period-current')).toHaveTextContent(`Closed up to ${formatLockDate(closed)}`);
    const items = within(screen.getByRole('list', { name: 'Pay period history' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Reopened');
    expect(items[0]).toHaveTextContent('Wrong hours');
    expect(items[1]).toHaveTextContent('Nothing closed →');
  });

  it('history names who acted for a company admin; a finance officer sees only their own', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    mockTeamList.mockResolvedValue({ users: [{ id: 'u1', firstName: 'Amina', lastName: 'Otieno' }] });
    const admin = render(<PayPeriodLockPanel role="company_admin" userId="u2" />);
    expect(await screen.findByText(/Amina Otieno/)).toHaveTextContent('Reopened');
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('· you');
    admin.unmount();

    mockTeamList.mockClear();
    render(<PayPeriodLockPanel role="finance_officer" userId="u2" />);
    expect((await screen.findAllByRole('listitem'))[1]).toHaveTextContent('· you');
    expect(screen.queryByText(/Amina Otieno/)).not.toBeInTheDocument();
    expect(mockTeamList).not.toHaveBeenCalled();
  });

  it('a finance officer can close but is not offered reopen', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    render(<PayPeriodLockPanel role="finance_officer" userId="u2" />);
    await screen.findByRole('button', { name: 'Close period' });
    expect(screen.queryByRole('button', { name: 'Reopen period' })).not.toBeInTheDocument();
  });

  it('closes forward only, up to yesterday, and shows the new date', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    api.close.mockResolvedValue({ lock: { ...CLOSED, lockedThrough: yesterday } });
    render(<PayPeriodLockPanel role="finance_officer" userId="u2" />);
    await screen.findByRole('button', { name: 'Close period' });

    expect(button('Close period')).toBeDisabled();
    for (const bad of [closed, addDays(closed, -1), addDays(yesterday, 1)]) {
      type('Close up to', bad);
      expect(button('Close period')).toBeDisabled();
    }
    type('Close up to', yesterday);
    type('Note (optional)', '  Pay day ');
    fireEvent.click(button('Close period'));

    // Asked first: the date, and who can undo it. Cancel and a new date ask again.
    expect(screen.getByText(/^Close labour and attendance up to and including/)).toHaveTextContent(formatLockDate(yesterday));
    expect(screen.getByText(/can no longer be added, edited or deleted\s+by anyone, company admins included/)).toBeInTheDocument();
    expect(screen.getByText(/still waiting on a phone will be refused/)).toBeInTheDocument();
    expect(screen.getByText(/Only a company admin can undo this, with a reason/)).toBeInTheDocument();
    fireEvent.click(button('Cancel'));
    expect(screen.queryByText(/can undo this/)).not.toBeInTheDocument();
    fireEvent.click(button('Close period'));
    type('Close up to', addDays(yesterday, -1));
    expect(screen.queryByText(/can undo this/)).not.toBeInTheDocument();
    type('Close up to', yesterday);
    fireEvent.click(button('Close period'));
    expect(api.close).not.toHaveBeenCalled();
    fireEvent.click(button('Yes, close period'));

    await waitFor(() => expect(api.close).toHaveBeenCalledWith({ lockedThrough: yesterday, reason: 'Pay day' }));
    expect(await screen.findByText('Pay period closed.')).toBeInTheDocument();
    expect(screen.getByTestId('pay-period-current')).toHaveTextContent(formatLockDate(yesterday));
    expect(screen.getByText(/Already closed up to yesterday/)).toBeInTheDocument();
  });

  it('a company admin reopens backward only and must give a reason', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    api.reopen.mockResolvedValue({ lock: { ...CLOSED, lockedThrough: addDays(closed, -5) } });
    render(<PayPeriodLockPanel role="company_admin" userId="u2" />);
    await screen.findByRole('button', { name: 'Reopen period' });

    type('Keep closed up to', addDays(closed, -5));
    expect(button('Reopen period')).toBeDisabled();
    type('Reason (required)', '   ');
    expect(button('Reopen period')).toBeDisabled();
    type('Reason (required)', 'Correct hours');
    type('Keep closed up to', closed);
    expect(button('Reopen period')).toBeDisabled();
    type('Keep closed up to', addDays(closed, -5));
    fireEvent.click(button('Reopen period'));
    await waitFor(() => expect(api.reopen).toHaveBeenCalledWith({ lockedThrough: addDays(closed, -5), reason: 'Correct hours' }));
    expect(await screen.findByText('Pay period reopened.')).toBeInTheDocument();
  });

  it('reopening everything sends null and still needs a reason', async () => {
    api.get.mockResolvedValue({ lock: CLOSED });
    api.reopen.mockResolvedValue({ lock: OPEN });
    render(<PayPeriodLockPanel role="company_admin" userId="u2" />);
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(button('Reopen period')).toBeDisabled();
    type('Reason (required)', 'Closed by mistake');
    fireEvent.click(button('Reopen period'));
    await waitFor(() => expect(api.reopen).toHaveBeenCalledWith({ lockedThrough: null, reason: 'Closed by mistake' }));
    expect(await screen.findByText('Nothing closed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen period' })).not.toBeInTheDocument();
  });

  it('shows the API message when a close is refused, keeps what was typed and refreshes the state', async () => {
    api.get.mockResolvedValueOnce({ lock: OPEN }).mockResolvedValue({ lock: CLOSED });
    api.close.mockRejectedValue(new (ApiError as unknown as new (s: number, c: string, m: string) => Error)(422, 'VALIDATION_ERROR', 'Labour is already closed'));
    render(<PayPeriodLockPanel role="company_admin" userId="u2" />);
    await screen.findByRole('button', { name: 'Close period' });
    type('Close up to', yesterday);
    fireEvent.click(button('Close period'));
    fireEvent.click(button('Yes, close period'));
    expect(await screen.findByText('Labour is already closed')).toBeInTheDocument();
    expect(screen.getByLabelText('Close up to')).toHaveValue(yesterday);
    await waitFor(() => expect(screen.getByTestId('pay-period-current')).toHaveTextContent(formatLockDate(closed)));
    expect(screen.getByText('Labour is already closed')).toBeInTheDocument();
  });

  it('a failed load shows an error with Retry, never "Nothing closed"', async () => {
    api.get.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ lock: CLOSED });
    render(<PayPeriodLockPanel role="company_admin" userId="u2" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('pay-period-current')).toHaveTextContent('Closed up to');
  });
});

describe('Settings page', () => {
  function signIn(role: UserRole) {
    const user: AuthUser = {
      id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role, companyId: 'c1',
      currency: 'KES', canViewFinance: true, defaultProjectId: null, defaultSiteId: null,
    };
    useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
  }

  it.each(['company_admin', 'finance_officer'] as const)('%s sees the Pay Period section', async (role) => {
    signIn(role);
    api.get.mockResolvedValue({ lock: OPEN });
    render(<SettingsPage />);
    expect(await screen.findByRole('button', { name: 'Close period' })).toBeInTheDocument();
  });

  it.each(['project_manager', 'site_supervisor', 'contractor', 'consultant', 'worker', 'viewer'] as const)(
    '%s does not see it and the page does not request it', async (role) => {
      signIn(role);
      render(<SettingsPage />);
      await screen.findByLabelText('Default Project');
      expect(screen.queryByText('Pay Period')).not.toBeInTheDocument();
      expect(api.get).not.toHaveBeenCalled();
    },
  );
});
