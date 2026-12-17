import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { createRouter } from '@tanstack/react-router';

import { NotFound, RouteError } from './components/RouteError';
import { isApiError } from './lib/api';
import { routeTree } from './routeTree.gen';

export interface RouterContext {
  queryClient: QueryClient;
}

export function getRouter() {
  // Any 401 means the session has ended: go to sign-in and come back afterwards.
  const onError = (e: unknown) => {
    if (isApiError(e) && e.code === 'unauthenticated' && typeof window !== 'undefined') {
      queryClient.removeQueries({ queryKey: ['me'] });
      if (!window.location.pathname.startsWith('/sign-in')) {
        void router.navigate({ to: '/sign-in', search: { redirect: window.location.pathname + window.location.search } });
      }
    }
  };
  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        retry: (count, e) => !(isApiError(e) && e.status > 0 && e.status < 500) && count < 2,
        refetchOnWindowFocus: true
      }
    }
  });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
    scrollRestoration: true
  });
  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
