import { useCallback, useState } from 'react';

/** Cursor paging with Previous/Next. Reset when the filters change by passing a new `resetKey`. */
export function useCursorPager(resetKey: string) {
  const [state, setState] = useState<{ key: string; stack: (string | null)[] }>({ key: resetKey, stack: [null] });
  const stack = state.key === resetKey ? state.stack : [null];
  const cursor = stack[stack.length - 1] ?? null;
  const next = useCallback((c: string) => setState({ key: resetKey, stack: [...stack, c] }), [resetKey, stack]);
  const prev = useCallback(() => setState({ key: resetKey, stack: stack.length > 1 ? stack.slice(0, -1) : stack }), [resetKey, stack]);
  const first = useCallback(() => setState({ key: resetKey, stack: [null] }), [resetKey]);
  return { cursor, page: stack.length, next, prev, first };
}

export function Pager({
  pager,
  nextCursor
}: {
  pager: ReturnType<typeof useCursorPager>;
  nextCursor: string | null | undefined;
}) {
  if (pager.page === 1 && !nextCursor) return null;
  return (
    <nav aria-label="Pages" className="flex items-center gap-2 mt-3">
      <button type="button" className="btn" onClick={pager.prev} disabled={pager.page === 1}>
        Previous
      </button>
      <span className="sub">Page {pager.page}</span>
      <button type="button" className="btn" onClick={() => nextCursor && pager.next(nextCursor)} disabled={!nextCursor}>
        Next
      </button>
      {pager.page > 2 && (
        <button type="button" className="btn link" onClick={pager.first}>
          First page
        </button>
      )}
    </nav>
  );
}
