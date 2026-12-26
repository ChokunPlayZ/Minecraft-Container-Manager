import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { api, ApiError } from '../api/client';
import { credentialToJSON, isPasskeyCancelled, parseRequestOptions, passkeyErrorMessage, passkeyUnavailableReason } from '../lib/webauthn';
import { AuthScreen } from '../components/auth-screen';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import type { Me } from '../api/types';

export const Route = createFileRoute('/login')({
  component: LoginRoute,
});

function LoginRoute() {
  const { status, setAuthenticated } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (status === 'authenticated') void navigate({ to: '/dashboard', replace: true });
    if (status === 'onboarding') void navigate({ to: '/onboarding', replace: true });
  }, [status, navigate]);

  useEffect(() => {
    if (needsCode) codeInput.current?.focus();
  }, [needsCode]);

  function finishSignIn(me: Me) {
    setAuthenticated(me);
    void navigate({ to: '/dashboard', replace: true });
  }

  function changeAccount() {
    setNeedsCode(false);
    setCode('');
    setPassword('');
    setError(null);
  }

  async function signInWithPasskey() {
    setBusy(true);
    setError(null);
    try {
      const begin = await api.passkeyLoginBegin();
      // No mediation: a button press wants the browser's modal prompt.
      const credential = (await navigator.credentials.get({
        publicKey: parseRequestOptions(begin.options.publicKey),
      })) as PublicKeyCredential | null;
      if (!credential) return;
      await api.passkeyLoginFinish(begin.login_id, credentialToJSON(credential));
      finishSignIn(await api.me());
    } catch (err) {
      if (!isPasskeyCancelled(err)) setError(passkeyErrorMessage(err) ?? signInError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    // Authenticator apps often show the code as two groups of three digits.
    const totpCode = needsCode ? code.replace(/\s/g, '') : undefined;
    if (totpCode === '') {
      // The server would read an empty code as the first step and just ask again.
      setError('Enter the 6-digit code from your authenticator app.');
      codeInput.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.login(email, password, totpCode);
      if ('2fa_required' in result) {
        setNeedsCode(true);
        return;
      }
      finishSignIn(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        void navigate({ to: '/onboarding', replace: true });
        return;
      }
      setError(signInError(err));
      if (needsCode) {
        codeInput.current?.focus();
        codeInput.current?.select();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthScreen
      title={needsCode ? 'Two-factor authentication' : 'Sign in'}
      subtitle={needsCode ? `Enter the code from your authenticator app for ${email}.` : 'Log in to manage your Minecraft servers.'}
    >
      <form onSubmit={onSubmit} className="space-y-4">
        {needsCode ? (
          <div key="code" className="space-y-1.5">
            <Label htmlFor="totp-code">6-digit code</Label>
            <Input
              ref={codeInput}
              id="totp-code"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
        ) : (
          <div key="credentials" className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={busy}>
          {needsCode ? (busy ? 'Verifying...' : 'Verify code') : (busy ? 'Signing in...' : 'Sign in')}
        </Button>
        {!needsCode && passkeyUnavailableReason() === null && (
          <Button variant="outline" className="w-full" onClick={() => void signInWithPasskey()} disabled={busy}>
            <KeyRound aria-hidden="true" />
            Sign in with a passkey
          </Button>
        )}
        {needsCode && (
          <Button variant="ghost" className="w-full" onClick={changeAccount} disabled={busy}>
            Use a different account
          </Button>
        )}
      </form>
    </AuthScreen>
  );
}

function signInError(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Failed to sign in';
  if (err.status === 429) return 'Too many sign-in attempts. Wait a few minutes, then try again.';
  // The server also answers 401 when the password stops being valid between steps.
  if (err.status === 401 && /totp/i.test(err.detail)) {
    return 'That code is not correct. Enter the current code from your authenticator app.';
  }
  return err.detail;
}
