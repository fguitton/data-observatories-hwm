import { Me } from '@ove/facility-api';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { ErrorState } from '~/components/States';
import { safeRedirect } from '~/lib/access';
import { request } from '~/lib/api';
import { meQuery } from '~/lib/queries';

const StartResponse = z.object({ dev_code: z.string().optional() }).passthrough();

export const Route = createFileRoute('/sign-in')({
  validateSearch: (s: Record<string, unknown>): { redirect?: string } => ({ redirect: typeof s.redirect === 'string' ? s.redirect : undefined }),
  head: () => ({ meta: [{ title: 'Sign in · OVE-HWM' }] }),
  component: SignIn
});

function SignIn() {
  const { redirect } = Route.useSearch();
  const router = useRouter();
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  const start = useMutation({
    mutationFn: (e: string) => request('/auth/email/start', { method: 'POST', base: '', body: { email: e }, schema: StartResponse.optional() }),
    onSuccess: (res, e) => {
      setSentTo(e);
      setDevCode(res?.dev_code ?? null);
      setCode('');
    }
  });
  const verify = useMutation({
    mutationFn: () => request('/auth/email/verify', { method: 'POST', base: '', body: { email: sentTo, code: code.trim() }, schema: Me }),
    onSuccess: (me) => {
      qc.setQueryData(meQuery.queryKey, me);
      void qc.invalidateQueries({ queryKey: ['allowed'] });
      const to = safeRedirect(redirect);
      // /oauth/* is the controller's (proxied), not a console route: load it as a page.
      if (to.startsWith('/oauth/')) window.location.assign(to);
      else router.history.push(to);
    }
  });

  useEffect(() => {
    if (sentTo) codeRef.current?.focus();
  }, [sentTo]);

  return (
    <main id="main" className="min-h-screen grid place-items-center p-6">
      <div className="card w-full max-w-sm">
        <h1 className="text-l m-0">OVE-HWM</h1>
        <p className="sub mb-6">Observatory hardware manager · sign in</p>
        {!sentTo ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              start.mutate(email.trim());
            }}
          >
            <label className="label" htmlFor="email">
              Email
            </label>
            <input
              id="email"
              type="email"
              className="field w-full"
              autoComplete="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            {start.error && <ErrorState error={start.error} title="Could not send a code." />}
            <button type="submit" className="btn primary w-full mt-4" disabled={start.isPending || !email.trim()}>
              {start.isPending ? 'Sending…' : 'Email me a sign-in code'}
            </button>
          </form>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              verify.mutate();
            }}
          >
            <p className="sub" role="status">
              We sent a code to <strong>{sentTo}</strong>. It expires in a few minutes.
            </p>
            {devCode && (
              <p className="banner warn" role="status">
                Development mode: the code is <span className="mono">{devCode}</span>
              </p>
            )}
            <label className="label mt-4" htmlFor="code">
              Sign-in code
            </label>
            <input
              id="code"
              ref={codeRef}
              className="field w-full mono"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            {verify.error && <ErrorState error={verify.error} title="That code did not work." />}
            <button type="submit" className="btn primary w-full mt-4" disabled={verify.isPending || !code.trim()}>
              {verify.isPending ? 'Checking…' : 'Sign in'}
            </button>
            <button
              type="button"
              className="btn link mt-2"
              onClick={() => {
                setSentTo(null);
                verify.reset();
              }}
            >
              Use a different email
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
