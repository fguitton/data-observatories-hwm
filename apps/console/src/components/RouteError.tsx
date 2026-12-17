import { Link, type ErrorComponentProps } from '@tanstack/react-router';

import { ErrorState } from './States';

export function RouteError({ error, reset }: ErrorComponentProps) {
  return (
    <main className="p-8">
      <h2>Something went wrong</h2>
      <ErrorState error={error} onRetry={reset} />
      <Link to="/" className="btn">
        Sites and rooms
      </Link>
    </main>
  );
}

export function NotFound() {
  return (
    <main className="p-8">
      <h2>Not found</h2>
      <p className="sub">This page does not exist.</p>
      <Link to="/" className="btn">
        Sites and rooms
      </Link>
    </main>
  );
}
