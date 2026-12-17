import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, Outlet, redirect, useRouter } from '@tanstack/react-router';
import { useState } from 'react';

import { hasRole, type MeT, scopeLabel } from '~/lib/access';
import { isApiError, request } from '~/lib/api';
import { ROLE_LABEL } from '~/lib/format';
import { meQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app')({
  beforeLoad: async ({ context, location }) => {
    try {
      await context.queryClient.ensureQueryData(meQuery);
    } catch (e) {
      if (isApiError(e) && e.code === 'unauthenticated') {
        throw redirect({ to: '/sign-in', search: { redirect: location.href } });
      }
      throw e;
    }
  },
  component: AppLayout
});

interface NavItem {
  to: '/' | '/schedule' | '/events' | '/alerts' | '/operations' | '/people' | '/machines' | '/configuration' | '/connections' | '/clients' | '/audit';
  label: string;
  show: (me: MeT | undefined) => boolean;
}

const NAV: NavItem[] = [
  { to: '/', label: 'Sites and rooms', show: () => true },
  { to: '/schedule', label: 'Schedule and holds', show: () => true },
  { to: '/events', label: 'Events', show: () => true },
  { to: '/alerts', label: 'Alerts', show: () => true },
  { to: '/operations', label: 'Operations', show: () => true },
  { to: '/people', label: 'People and grants', show: (me) => hasRole(me, ['administrator']) },
  { to: '/machines', label: 'Machines', show: (me) => hasRole(me, ['administrator']) },
  { to: '/configuration', label: 'Configuration', show: (me) => hasRole(me, ['administrator']) },
  { to: '/connections', label: 'Connections', show: () => true },
  { to: '/clients', label: 'Clients', show: (me) => hasRole(me, ['administrator']) },
  { to: '/audit', label: 'Audit', show: (me) => hasRole(me, ['engineer', 'administrator']) }
];

function ThemeToggle() {
  const [theme, setTheme] = useState(() => (typeof document !== 'undefined' ? document.documentElement.dataset.theme : 'dark') ?? 'dark');
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className="btn link !px-0"
      onClick={() => {
        document.documentElement.dataset.theme = next;
        try {
          localStorage.setItem('hwm-theme', next);
        } catch {
          /* private mode */
        }
        setTheme(next);
      }}
    >
      Use {next} theme
    </button>
  );
}

function AppLayout() {
  const me = useQuery(meQuery);
  const qc = useQueryClient();
  const router = useRouter();
  const signOut = useMutation({
    mutationFn: () => request('/auth/signout', { method: 'POST', base: '' }),
    onSettled: () => {
      qc.clear();
      void router.navigate({ to: '/sign-in', search: {} });
    }
  });
  const person = me.data?.person;

  return (
    <div className="grid min-h-screen" style={{ gridTemplateColumns: '220px minmax(0, 1fr)' }}>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:p-2 focus:bg-raised">
        Skip to content
      </a>
      <nav aria-label="Console" className="bg-panel border-r border-line px-4 py-5 flex flex-col">
        <h1 className="text-m m-0">OVE-HWM</h1>
        <p className="sub mb-6">Facility console</p>
        <ul className="list-none m-0 p-0 flex flex-col gap-0.5">
          {NAV.filter((n) => n.show(me.data)).map((n) => (
            <li key={n.to}>
              <Link
                to={n.to}
                activeOptions={{ exact: n.to === '/' }}
                className="block px-2.5 py-1.5 rounded-ctl no-underline text-s hover:bg-hover"
                activeProps={{ className: 'bg-hover font-semibold', 'aria-current': 'page' }}
              >
                {n.label}
              </Link>
            </li>
          ))}
        </ul>
        <div className="mt-8 sub">
          {person ? (
            <>
              <p className="m-0">
                Signed in as <strong className="text-text">{person.name}</strong>
              </p>
              <ul className="list-none m-0 p-0 mt-1">
                {me.data?.grants.map((g) => (
                  <li key={g.id}>
                    {ROLE_LABEL[g.role]} · {scopeLabel(g.scope)}
                  </li>
                ))}
                {me.data?.grants.length === 0 && <li>No grants yet. Ask an Administrator.</li>}
              </ul>
            </>
          ) : null}
          <div className="mt-3 flex flex-col items-start gap-1">
            <button type="button" className="btn" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
              Sign out
            </button>
            <ThemeToggle />
          </div>
        </div>
      </nav>
      <main id="main" tabIndex={-1} className="px-12 py-8 max-w-[1320px] min-w-0">
        <Outlet />
      </main>
    </div>
  );
}
