'use client';

import { Suspense, useState, FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { authApi, ApiError } from '@/lib/api';
import { COMPANY_SUSPENDED_MESSAGE } from '@/lib/company-suspended';
import { useAuthStore } from '@/store/auth.store';
import { safeNextPath } from '@/lib/safe-next-path';
import { ADMIN_CREATES_ACCOUNTS, publicRegistrationEnabled } from '@/lib/public-registration';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Alert, AlertDescription } from '@/components/ui/Alert';
import { AlertCircle, Clock } from 'lucide-react';

function LoginContent() {
  const router       = useRouter();
  const searchParams = useSearchParams()!;
  const { setAuth }  = useAuthStore();

  const reason    = searchParams.get('reason');
  const nextPath  = searchParams.get('next');
  const isExpired = reason === 'expired';
  // Sent here when the API answered COMPANY_SUSPENDED during a session.
  const isSuspended = reason === 'suspended';

  const [email,    setEmail]    = useState('');
  const [password, setPassword] = useState('');
  const [error,    setError]    = useState('');
  const [loading,  setLoading]  = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const data = await authApi.login(email, password);
      setAuth(data.user, data.accessToken);
      router.push(safeNextPath(nextPath));
    } catch (err) {
      if (err instanceof ApiError) {
        // A suspended company: the API client already gives the message to
        // show (lib/api.ts), not the server's text.
        setError(err.message);
      } else {
        setError('Something went wrong.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-8 shadow-sm">
      <div className="mb-6">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">Sign in</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Enter your credentials to access your workspace.
        </p>
      </div>

      {isExpired && (
        <Alert variant="warning" className="mb-4">
          <Clock className="h-4 w-4" />
          <AlertDescription>
            Your session has expired. Please log in again.
          </AlertDescription>
        </Alert>
      )}

      {isSuspended && error !== COMPANY_SUSPENDED_MESSAGE && (
        <Alert variant="warning" className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{COMPANY_SUSPENDED_MESSAGE}</AlertDescription>
        </Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <Input
          label="Email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@company.com"
          autoComplete="email"
          required
        />
        <div>
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••"
            autoComplete="current-password"
            required
          />
          <div className="mt-1 text-right">
            <Link
              href="/forgot-password"
              className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
            >
              Forgot password?
            </Link>
          </div>
        </div>

        {error && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <Button type="submit" loading={loading} className="w-full">
          Sign in
        </Button>
      </form>

      <p className="mt-6 text-center text-sm text-muted-foreground">
        {publicRegistrationEnabled() ? (
          <>
            Don&apos;t have an account?{' '}
            <Link href="/register" className="font-medium text-primary hover:underline underline-offset-4">
              Register
            </Link>
          </>
        ) : (
          ADMIN_CREATES_ACCOUNTS
        )}
      </p>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="rounded-xl border border-border bg-card p-8 shadow-sm h-[340px] animate-pulse" />}>
      <LoginContent />
    </Suspense>
  );
}
