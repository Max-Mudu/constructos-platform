'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { workerApi, ApiError } from '@/lib/api';
import { useSensitiveFieldsEnabled } from '@/lib/sensitive-fields';
import { formErrorState, currencyOptions } from '@/lib/workflows-form-errors';
import { SensitiveDataNotice } from '@/components/SensitiveDataNotice';
import { WorkerEmploymentStatus } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/Card';
import { Alert, AlertDescription } from '@/components/ui/Alert';
import { Skeleton } from '@/components/ui/Skeleton';
import { Breadcrumb } from '@/components/ui/Breadcrumb';
import { PageHeader } from '@/components/ui/PageHeader';
import { cn } from '@/lib/utils';
import { AlertCircle } from 'lucide-react';

const EMPLOYMENT_OPTIONS: { value: WorkerEmploymentStatus; label: string }[] = [
  { value: 'active',    label: 'Active' },
  { value: 'suspended', label: 'Suspended' },
  { value: 'inactive',  label: 'Inactive' },
];

export default function EditWorkerPage() {
  const { workerId } = useParams<{ workerId: string }>()!;
  const router = useRouter();

  const [form, setForm] = useState({
    firstName: '', lastName: '', email: '', phone: '', idNumber: '',
    trade: '', dailyWage: '', currency: 'KES',
    employmentStatus: 'active' as WorkerEmploymentStatus,
    emergencyContactName: '', emergencyContactPhone: '', notes: '',
  });
  // The API omits dailyWage/currency for callers without financial access.
  // When omitted, hide the pay fields and never send them, so saving the form
  // cannot overwrite the stored wage/currency.
  const [wageVisible, setWageVisible] = useState(true);
  // While the data-minimisation setting is disabled, the emergency contact is
  // not editable: a stored one is shown read-only and can only be removed, and
  // the request leaves both fields out unless removal was chosen.
  const sensitiveFields = useSensitiveFieldsEnabled();
  const [removeContact, setRemoveContact] = useState(false);
  // Only a company admin can make a worker who is not active active again
  // (the API answers 403 WORKER_REACTIVATION_DENIED otherwise). The status is
  // sent only when it was changed, so saving other fields never changes it.
  const role = useAuthStore((s) => s.user?.role);
  const [loadedStatus, setLoadedStatus] = useState<WorkerEmploymentStatus>('active');
  const [loadedActive, setLoadedActive] = useState(true);
  const canReactivate = role === 'company_admin';
  const activeLocked  = !canReactivate && !(loadedActive && loadedStatus === 'active');
  const [loading,    setLoading]    = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error,      setError]      = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  function set(k: string, v: string) { setForm((f) => ({ ...f, [k]: v })); }

  useEffect(() => {
    if (!workerId) return;
    workerApi
      .get(workerId)
      .then(({ worker }) => {
        setWageVisible(worker.dailyWage !== undefined);
        setLoadedStatus(worker.employmentStatus);
        setLoadedActive(worker.isActive);
        setForm({
          firstName:            worker.firstName,
          lastName:             worker.lastName,
          email:                worker.email          ?? '',
          phone:                worker.phone          ?? '',
          idNumber:             worker.idNumber       ?? '',
          trade:                worker.trade          ?? '',
          dailyWage:            worker.dailyWage      ? String(Number(worker.dailyWage)) : '',
          currency:             worker.currency ?? 'KES',
          employmentStatus:     worker.employmentStatus,
          emergencyContactName: worker.emergencyContactName  ?? '',
          emergencyContactPhone: worker.emergencyContactPhone ?? '',
          notes:                worker.notes          ?? '',
        });
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Failed to load'))
      .finally(() => setLoading(false));
  }, [workerId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    setFieldErrors({});

    try {
      await workerApi.update(workerId, {
        firstName:             form.firstName,
        lastName:              form.lastName,
        email:                 form.email   || null,
        phone:                 form.phone   || null,
        idNumber:              form.idNumber || null,
        trade:                 form.trade   || null,
        ...(wageVisible && {
          dailyWage:           form.dailyWage ? Number(form.dailyWage) : null,
          currency:            form.currency,
        }),
        ...(form.employmentStatus !== loadedStatus && { employmentStatus: form.employmentStatus }),
        ...(sensitiveFields ? {
          emergencyContactName:  form.emergencyContactName  || null,
          emergencyContactPhone: form.emergencyContactPhone || null,
        } : removeContact && { emergencyContactName: null, emergencyContactPhone: null }),
        notes:                 form.notes || null,
      });
      router.push(`/workers/${workerId}`);
    } catch (e) {
      const shown = formErrorState(e, ['firstName', 'lastName', 'email', 'phone', 'idNumber', 'trade', 'dailyWage', 'emergencyContactName', 'emergencyContactPhone'], 'Something went wrong');
      setFieldErrors(shown.fieldErrors);
      setError(shown.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="px-6 py-8 max-w-2xl space-y-4 animate-fade-in">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <div className="px-6 py-8 max-w-2xl space-y-6 animate-fade-in">
      <Breadcrumb items={[
        { label: 'Workers', href: '/workers' },
        { label: 'Worker', href: `/workers/${workerId}` },
        { label: 'Edit' },
      ]} />
      <PageHeader title="Edit Worker" />

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        <Card>
          <CardHeader><CardTitle className="text-base">Personal Information</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-4">
            <Input
              label="First Name"
              value={form.firstName}
              onChange={(e) => set('firstName', e.target.value)}
              required
              error={fieldErrors.firstName?.[0]}
            />
            <Input
              label="Last Name"
              value={form.lastName}
              onChange={(e) => set('lastName', e.target.value)}
              required
              error={fieldErrors.lastName?.[0]}
            />
            <Input
              label="Email"
              type="email"
              value={form.email}
              onChange={(e) => set('email', e.target.value)}
              error={fieldErrors.email?.[0]}
            />
            <Input
              label="Phone"
              type="tel"
              value={form.phone}
              onChange={(e) => set('phone', e.target.value)}
              error={fieldErrors.phone?.[0]}
            />
            <Input
              label="ID / National ID"
              value={form.idNumber}
              onChange={(e) => set('idNumber', e.target.value)}
              error={fieldErrors.idNumber?.[0]}
            />
            <Input
              label="Trade / Skill"
              value={form.trade}
              onChange={(e) => set('trade', e.target.value)}
              error={fieldErrors.trade?.[0]}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Pay Rate & Status</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-4">
            {wageVisible && (
              <>
                <Input
                  label="Daily Wage"
                  type="number"
                  value={form.dailyWage}
                  onChange={(e) => set('dailyWage', e.target.value)}
                  error={fieldErrors.dailyWage?.[0]}
                />
                <Select
                  label="Currency"
                  value={form.currency}
                  onChange={(e) => set('currency', e.target.value)}
                >
                  {currencyOptions(form.currency).map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </Select>
              </>
            )}
            <div className="col-span-2">
              <Select
                label="Employment Status"
                value={form.employmentStatus}
                onChange={(e) => set('employmentStatus', e.target.value)}
              >
                {EMPLOYMENT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value} disabled={o.value === 'active' && activeLocked}>{o.label}</option>
                ))}
              </Select>
              {activeLocked && (
                <p className="mt-1 text-xs text-muted-foreground">Only a company admin can reactivate this worker.</p>
              )}
            </div>
          </CardContent>
        </Card>

        {sensitiveFields ? (
          <Card>
            <CardHeader><CardTitle className="text-base">Emergency Contact</CardTitle></CardHeader>
            <CardContent className="grid grid-cols-2 gap-4">
              <Input
                label="Contact Name"
                value={form.emergencyContactName}
                onChange={(e) => set('emergencyContactName', e.target.value)}
                error={fieldErrors.emergencyContactName?.[0]}
              />
              <Input
                label="Contact Phone"
                type="tel"
                value={form.emergencyContactPhone}
                onChange={(e) => set('emergencyContactPhone', e.target.value)}
                error={fieldErrors.emergencyContactPhone?.[0]}
              />
            </CardContent>
          </Card>
        ) : (form.emergencyContactName || form.emergencyContactPhone) && (
          <Card>
            <CardHeader><CardTitle className="text-base">Emergency Contact</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {removeContact ? (
                <p className="text-sm text-muted-foreground">The emergency contact will be removed when you save.</p>
              ) : (
                <dl className="grid grid-cols-2 gap-4 text-sm">
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Contact Name</dt>
                    <dd className="mt-1 text-foreground">{form.emergencyContactName || '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Contact Phone</dt>
                    <dd className="mt-1 text-foreground">{form.emergencyContactPhone || '—'}</dd>
                  </div>
                </dl>
              )}
              <p className="text-xs text-muted-foreground">Recorded earlier. It can be removed but not changed.</p>
              <Button type="button" variant="outline" size="sm" onClick={() => setRemoveContact((v) => !v)}>
                {removeContact ? 'Keep emergency contact' : 'Remove emergency contact'}
              </Button>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader><CardTitle className="text-base">Notes</CardTitle></CardHeader>
          <CardContent>
            <textarea
              value={form.notes}
              onChange={(e) => set('notes', e.target.value)}
              rows={3}
              placeholder="Optional notes…"
              aria-label="Notes"
              aria-describedby="worker-notes-notice"
              className={cn(
                'flex w-full rounded-lg border border-border bg-navy-base px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground',
                'transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                'disabled:cursor-not-allowed disabled:opacity-50 resize-none',
              )}
            />
            <SensitiveDataNotice id="worker-notes-notice" className="mt-2" />
          </CardContent>
        </Card>

        <div className="flex gap-3 justify-end">
          <Link href={`/workers/${workerId}`}>
            <Button type="button" variant="outline">Cancel</Button>
          </Link>
          <Button type="submit" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save Changes'}
          </Button>
        </div>
      </form>
    </div>
  );
}
