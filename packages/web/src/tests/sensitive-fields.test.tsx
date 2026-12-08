/**
 * Data-minimisation setting in the web app (lib/sensitive-fields.ts). The
 * setting comes from GET /companies/me. While it is disabled, or unknown, the
 * emergency contact inputs and adding safety incidents are hidden, stored
 * values are shown read-only, those keys are left out of requests, and a short
 * notice is shown by the free-text fields and the daily report photos. While
 * it is enabled the forms are as before and no notice is shown.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';

const mockCompanyGet = jest.fn();
const mockWorkerGet = jest.fn();
const mockWorkerCreate = jest.fn();
const mockWorkerUpdate = jest.fn();
const mockSiteWorkers = jest.fn();
const mockGetTask = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message);
    }
  }
  return {
    ApiError,
    companyApi: { get: (...a: unknown[]) => mockCompanyGet(...a) },
    workerApi: {
      get: (...a: unknown[]) => mockWorkerGet(...a),
      create: (...a: unknown[]) => mockWorkerCreate(...a),
      update: (...a: unknown[]) => mockWorkerUpdate(...a),
      listSiteWorkers: (...a: unknown[]) => mockSiteWorkers(...a),
    },
    attendanceApi: { create: jest.fn(), update: jest.fn() },
    labourApi: { create: jest.fn(), update: jest.fn() },
    scheduleApi: { getTask: (...a: unknown[]) => mockGetTask(...a), updateTask: jest.fn() },
    projectApi: { list: jest.fn(async () => ({ projects: [] })) },
    siteApi: { list: jest.fn(async () => ({ sites: [] })) },
    drawingApi: { list: jest.fn(async () => ({ drawings: [] })) },
    instructionApi: { create: jest.fn() },
  };
});

jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ projectId: 'p1', siteId: 's1', workerId: 'w1', taskId: 't1' })),
}));

jest.mock('@/components/daily/ReportContext', () => ({
  useReport: () => ({
    notes: '', setNotes: jest.fn(), notesStatus: 'saved', notesError: null, notesConflict: null,
    flushNotes: jest.fn(), resolveNotesConflict: jest.fn(),
    report: { status: 'draft', canEdit: true, photos: [] },
    projectId: 'p1', siteId: 's1', reportId: 'r1', addPhoto: jest.fn(),
  }),
}));

import type { AttendanceRecord, AuthUser, LabourEntry, ScheduleTask, UserRole, Worker } from '@/lib/types';
import type { DailyReportSections } from '@/lib/daily-report-types';
import {
  HEALTH_NOTICE, PHOTO_NOTICE, loadSensitiveDataFields, resetSensitiveDataFieldsCache,
} from '@/lib/sensitive-fields';
import { useAuthStore } from '@/store/auth.store';
import { emptyContent, emptyDelay } from '@/components/daily/content';
import { SectionEditor } from '@/components/daily/editors';
import { NotesInput } from '@/components/daily/NotesInput';
import { PhotoSection } from '@/components/daily/Photos';
import { describeError } from '@/components/daily/report-errors';
import { EditAttendanceRecordDialog } from '@/components/workflows/AttendanceRecordDialogs';
import { EditLabourEntryDialog } from '@/components/workflows/LabourEntryDialogs';
import NewWorkerPage from '@/app/(app)/workers/new/page';
import EditWorkerPage from '@/app/(app)/workers/[workerId]/edit/page';
import NewAttendancePage from '@/app/(app)/projects/[projectId]/sites/[siteId]/attendance/new/page';
import NewLabourEntryPage from '@/app/(app)/projects/[projectId]/sites/[siteId]/labour/new/page';
import TaskDetailPage from '@/app/(app)/projects/[projectId]/sites/[siteId]/schedules/[taskId]/page';
import NewInstructionPage from '@/app/(app)/consultants/instructions/new/page';

type Setting = 'disabled' | 'enabled';

const asUser = (role: UserRole) => {
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role, companyId: 'c1',
    currency: 'KES', canViewFinance: false, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
};

const worker = (o: Partial<Worker> = {}): Worker => ({
  id: 'w1', companyId: 'c1', firstName: 'Juma', lastName: 'Otieno', email: null, phone: null, idNumber: null, trade: null,
  employmentStatus: 'active', isActive: true, emergencyContactName: null, emergencyContactPhone: null,
  notes: null, photoUrl: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  ...o,
});

function setting(value: Setting) {
  mockCompanyGet.mockResolvedValue({ company: { id: 'c1' }, sensitiveDataFields: value });
}

/** Renders and lets the setting request (and any page loads) settle. */
async function show(ui: React.ReactElement) {
  await act(async () => { render(ui); });
  await act(async () => { await Promise.resolve(); });
}

const notices = () => screen.queryAllByText(HEALTH_NOTICE);
const NOTICE_RE = /Do not enter health or family information./;

async function submitForm() {
  await act(async () => {
    fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  });
}

beforeEach(() => {
  resetSensitiveDataFieldsCache();
  mockCompanyGet.mockReset();
  mockWorkerGet.mockReset();
  mockWorkerCreate.mockReset();
  mockWorkerUpdate.mockReset();
  mockSiteWorkers.mockReset();
  mockGetTask.mockReset();
  mockWorkerCreate.mockResolvedValue({ worker: worker() });
  mockWorkerUpdate.mockResolvedValue({ worker: worker() });
  mockSiteWorkers.mockResolvedValue({ workers: [worker()] });
  asUser('company_admin');
});

// ─── The setting ──────────────────────────────────────────────────────────────

describe('loadSensitiveDataFields', () => {
  it('returns the API value and reuses it for a minute', async () => {
    setting('enabled');
    await expect(loadSensitiveDataFields()).resolves.toBe('enabled');
    await expect(loadSensitiveDataFields()).resolves.toBe('enabled');
    expect(mockCompanyGet).toHaveBeenCalledTimes(1);
  });

  it('returns disabled when the API says so', async () => {
    setting('disabled');
    await expect(loadSensitiveDataFields()).resolves.toBe('disabled');
  });

  it('treats a failed request as disabled and asks again next time', async () => {
    mockCompanyGet.mockRejectedValueOnce(new Error('offline'));
    await expect(loadSensitiveDataFields()).resolves.toBe('disabled');
    setting('enabled');
    await expect(loadSensitiveDataFields()).resolves.toBe('enabled');
    expect(mockCompanyGet).toHaveBeenCalledTimes(2);
  });

  it('asks again after a request that failed at once', async () => {
    mockCompanyGet.mockImplementationOnce(() => { throw new Error('no client'); });
    await expect(loadSensitiveDataFields()).resolves.toBe('disabled');
    setting('enabled');
    await expect(loadSensitiveDataFields()).resolves.toBe('enabled');
    expect(mockCompanyGet).toHaveBeenCalledTimes(2);
  });

  it('shares one request between callers that ask at the same time', async () => {
    setting('enabled');
    const [a, b] = await Promise.all([loadSensitiveDataFields(), loadSensitiveDataFields()]);
    expect([a, b]).toEqual(['enabled', 'enabled']);
    expect(mockCompanyGet).toHaveBeenCalledTimes(1);
  });

  it('treats a missing or unknown value as disabled', async () => {
    mockCompanyGet.mockResolvedValueOnce({ company: { id: 'c1' } });
    await expect(loadSensitiveDataFields()).resolves.toBe('disabled');
    mockCompanyGet.mockResolvedValueOnce({ company: { id: 'c1' }, sensitiveDataFields: 'on' });
    await expect(loadSensitiveDataFields()).resolves.toBe('disabled');
  });
});

// ─── Worker forms: the emergency contact ─────────────────────────────────────

describe('new worker form', () => {
  it('disabled: no emergency contact inputs, the request leaves them out, notes get the notice', async () => {
    setting('disabled');
    await show(<NewWorkerPage />);
    expect(screen.queryByText('Emergency Contact')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Contact Name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Contact Phone')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Notes')).toHaveAccessibleDescription(HEALTH_NOTICE);

    fireEvent.change(screen.getByLabelText('First Name'), { target: { value: 'Ali' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Hassan' } });
    await submitForm();
    expect(mockWorkerCreate).toHaveBeenCalledTimes(1);
    const payload = mockWorkerCreate.mock.calls[0][0];
    expect(payload).toMatchObject({ firstName: 'Ali', lastName: 'Hassan' });
    expect(payload).not.toHaveProperty('emergencyContactName');
    expect(payload).not.toHaveProperty('emergencyContactPhone');
  });

  it('enabled: the emergency contact inputs are shown and sent, and there is no notice', async () => {
    setting('enabled');
    await show(<NewWorkerPage />);
    expect(screen.getByText('Emergency Contact')).toBeInTheDocument();
    expect(notices()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('First Name'), { target: { value: 'Ali' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Hassan' } });
    fireEvent.change(screen.getByLabelText('Contact Name'), { target: { value: 'Mary Hassan' } });
    fireEvent.change(screen.getByLabelText('Contact Phone'), { target: { value: '+254700000002' } });
    await submitForm();
    expect(mockWorkerCreate.mock.calls[0][0]).toMatchObject({
      emergencyContactName: 'Mary Hassan', emergencyContactPhone: '+254700000002',
    });
  });

  it('hides the inputs while the setting is still unknown', async () => {
    mockCompanyGet.mockReturnValue(new Promise(() => undefined)); // never answers
    await show(<NewWorkerPage />);
    expect(screen.queryByLabelText('Contact Name')).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
  });
});

describe('edit worker form', () => {
  const stored = worker({ emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000099' });

  it('disabled: a stored contact is read-only and is not sent back', async () => {
    setting('disabled');
    mockWorkerGet.mockResolvedValue({ worker: stored });
    await show(<EditWorkerPage />);
    expect(screen.queryByLabelText('Contact Name')).not.toBeInTheDocument();
    expect(screen.getByText('Stored Contact')).toBeInTheDocument();
    expect(screen.getByText('+254700000099')).toBeInTheDocument();
    expect(screen.getByLabelText('Notes')).toHaveAccessibleDescription(HEALTH_NOTICE);

    fireEvent.change(screen.getByLabelText(/Trade/i), { target: { value: 'Mason' } });
    await submitForm();
    const payload = mockWorkerUpdate.mock.calls[0][1];
    expect(payload).toMatchObject({ trade: 'Mason' });
    expect(payload).not.toHaveProperty('emergencyContactName');
    expect(payload).not.toHaveProperty('emergencyContactPhone');
  });

  it('disabled: the stored contact can be removed', async () => {
    setting('disabled');
    mockWorkerGet.mockResolvedValue({ worker: stored });
    await show(<EditWorkerPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove emergency contact' }));
    expect(screen.queryByText('Stored Contact')).not.toBeInTheDocument();
    await submitForm();
    expect(mockWorkerUpdate.mock.calls[0][1]).toMatchObject({ emergencyContactName: null, emergencyContactPhone: null });
  });

  it('disabled: no emergency contact section when none is stored', async () => {
    setting('disabled');
    mockWorkerGet.mockResolvedValue({ worker: worker() });
    await show(<EditWorkerPage />);
    expect(screen.queryByText('Emergency Contact')).not.toBeInTheDocument();
  });

  it('enabled: the inputs hold the stored contact and are sent', async () => {
    setting('enabled');
    mockWorkerGet.mockResolvedValue({ worker: stored });
    await show(<EditWorkerPage />);
    expect(screen.getByLabelText('Contact Name')).toHaveValue('Stored Contact');
    expect(notices()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Contact Phone'), { target: { value: '+254700000100' } });
    await submitForm();
    expect(mockWorkerUpdate.mock.calls[0][1]).toMatchObject({
      emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000100',
    });
  });
});

// ─── Daily report ─────────────────────────────────────────────────────────────

type Safety = DailyReportSections['safety'];
const safety = (o: Partial<Safety> = {}): Safety => ({ ...emptyContent().safety, ...o });
const STORED_INCIDENT = { type: 'first_aid' as const, description: 'Stored incident text' };

describe('daily report safety section', () => {
  it('disabled: no adding incidents; stored ones are read-only and can be removed; notes get the notice', async () => {
    setting('disabled');
    const onChange = jest.fn();
    await show(<SectionEditor section="safety" value={safety({ incidents: [STORED_INCIDENT] })} onChange={onChange} flagged={new Set()} />);
    expect(screen.queryByRole('button', { name: /Add incident/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByText('First aid')).toBeInTheDocument();
    expect(screen.getByText('Stored incident text')).toBeInTheDocument();
    expect(screen.getByLabelText('Notes')).toHaveAccessibleDescription(HEALTH_NOTICE);
    // "Any incidents today?" and the toolbox talk stay.
    expect(screen.getByText('Any incidents today?')).toBeInTheDocument();
    expect(screen.getByLabelText('Toolbox talk topic')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove incident 1' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ incidents: [] }));
  });

  it('disabled: no incident area at all when none is stored', async () => {
    setting('disabled');
    await show(<SectionEditor section="safety" value={safety()} onChange={jest.fn()} flagged={new Set()} />);
    expect(screen.queryByRole('button', { name: /Add incident/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Incident 1/)).not.toBeInTheDocument();
  });

  it('enabled: incidents can be added and edited, and there is no notice', async () => {
    setting('enabled');
    const onChange = jest.fn();
    await show(<SectionEditor section="safety" value={safety({ incidents: [STORED_INCIDENT] })} onChange={onChange} flagged={new Set()} />);
    expect(screen.getByRole('button', { name: /Add incident/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Type')).toHaveValue('first_aid');
    expect(notices()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /Add incident/ }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ incidents: [STORED_INCIDENT, { type: 'near_miss', description: '' }] }));
  });
});

describe('daily report notices', () => {
  it('disabled: a delay caused by a safety stoppage gets the notice; other causes do not', async () => {
    setting('disabled');
    const delays = [{ ...emptyDelay(), cause: 'safety_stoppage' as const }, { ...emptyDelay(), cause: 'weather' as const }];
    await show(<SectionEditor section="delays" value={delays} onChange={jest.fn()} flagged={new Set()} />);
    const fields = screen.getAllByLabelText('What happened');
    expect(fields[0]).toHaveAccessibleDescription(HEALTH_NOTICE);
    expect(fields[1]).not.toHaveAccessibleDescription(HEALTH_NOTICE);
    expect(notices()).toHaveLength(1);
  });

  it('disabled: remarks get the notice', async () => {
    setting('disabled');
    await show(<SectionEditor section="remarks" value="" onChange={jest.fn()} flagged={new Set()} />);
    expect(screen.getByLabelText('Remarks')).toHaveAccessibleDescription(HEALTH_NOTICE);
  });

  it('disabled: manpower notes get the notice', async () => {
    setting('disabled');
    await show(<SectionEditor section="manpower" value={emptyContent().manpower} onChange={jest.fn()} flagged={new Set()} />);
    expect(screen.getByLabelText('Notes')).toHaveAccessibleDescription(HEALTH_NOTICE);
  });

  it('disabled: the site notes get the notice', async () => {
    setting('disabled');
    await show(<NotesInput />);
    expect(screen.getByLabelText('What happened on site today?')).toHaveAccessibleDescription(NOTICE_RE);
  });

  it('disabled: the photos get the photo notice', async () => {
    setting('disabled');
    await show(<PhotoSection />);
    expect(screen.getByText(PHOTO_NOTICE)).toBeInTheDocument();
  });

  it('enabled: none of these notices is shown', async () => {
    setting('enabled');
    await show(
      <>
        <SectionEditor section="remarks" value="" onChange={jest.fn()} flagged={new Set()} />
        <SectionEditor section="delays" value={[{ ...emptyDelay(), cause: 'safety_stoppage' }]} onChange={jest.fn()} flagged={new Set()} />
        <SectionEditor section="manpower" value={emptyContent().manpower} onChange={jest.fn()} flagged={new Set()} />
        <NotesInput />
        <PhotoSection />
      </>,
    );
    expect(notices()).toHaveLength(0);
    expect(screen.queryByText(PHOTO_NOTICE)).not.toBeInTheDocument();
  });

  it('the refusal code is shown in plain words', () => {
    const view = describeError({ code: 'FIELD_NOT_COLLECTED' });
    expect(view.title).toBe('Incidents are not recorded here');
    expect(view.retryable).toBe(false);
  });
});

// ─── Notes in other forms ─────────────────────────────────────────────────────

const attendanceRecord = {
  id: 'a1', date: '2026-12-01', status: 'present', checkInTime: '08:00', checkOutTime: '17:00', notes: null,
  worker: { id: 'w1', firstName: 'Juma', lastName: 'Otieno' },
} as unknown as AttendanceRecord;

const labourEntry = {
  id: 'l1', date: '2026-12-01', hoursWorked: '8', notes: null, currency: 'KES',
  worker: { id: 'w1', firstName: 'Juma', lastName: 'Otieno' },
} as unknown as LabourEntry;

const task = {
  id: 't1', companyId: 'c1', projectId: 'p1', siteId: 's1', contractorId: 'k1', workPackageId: null,
  title: 'Slab level 2', description: null, area: null, materialsRequired: null, equipmentRequired: null,
  plannedStartDate: null, plannedEndDate: null, actualStartDate: null, actualEndDate: null,
  plannedProgress: null, actualProgress: null, status: 'in_progress', delayReason: null, comments: null,
  createdById: 'me', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  contractor: { id: 'k1', name: 'Acme Builders', tradeSpecialization: null }, workPackage: null,
  createdBy: { id: 'me', firstName: 'Me', lastName: 'User' }, milestones: [], outgoingDeps: [], incomingDeps: [],
} as unknown as ScheduleTask;

describe.each(['disabled', 'enabled'] as const)('notes notices in other forms (%s)', (value) => {
  const expected = value === 'disabled' ? 1 : 0;
  beforeEach(() => {
    setting(value);
    mockGetTask.mockResolvedValue({ task });
  });

  it('attendance: new record page', async () => {
    await show(<NewAttendancePage />);
    expect(notices()).toHaveLength(expected);
  });

  it('attendance edit dialog', async () => {
    await show(<EditAttendanceRecordDialog projectId="p1" siteId="s1" record={attendanceRecord} onClose={jest.fn()} onDone={jest.fn()} />);
    const notes = within(screen.getByRole('dialog')).getByLabelText('Notes');
    expect(notes).toBeInTheDocument();
    expect(notices()).toHaveLength(expected);
  });

  it('labour: new entry page', async () => {
    await show(<NewLabourEntryPage />);
    expect(notices()).toHaveLength(expected);
  });

  it('labour edit dialog', async () => {
    await show(<EditLabourEntryDialog projectId="p1" siteId="s1" entry={labourEntry} onClose={jest.fn()} onDone={jest.fn()} />);
    expect(notices()).toHaveLength(expected);
  });

  it('schedule task: delay reason and comments', async () => {
    asUser('site_supervisor');
    await show(<TaskDetailPage />);
    expect(screen.getByText('Delay Reason')).toBeInTheDocument();
    expect(notices()).toHaveLength(expected * 2);
  });

  it('new instruction: description', async () => {
    await show(<NewInstructionPage />);
    expect(screen.getByText('Description / Details')).toBeInTheDocument();
    expect(notices()).toHaveLength(expected);
  });
});
