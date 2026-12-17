import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useState } from 'react';

import { describeError } from '~/lib/api';
import { formatTime } from '~/lib/format';
import {
  isTerminal,
  newIdempotencyKey,
  type OperationDraft,
  type OperationT,
  previewOperation,
  progressText,
  runOperation,
  STATUS_LABEL,
  STEP_GLYPH
} from '~/lib/operations';
import { operationQuery } from '~/lib/queries';

import { Modal, ReasonField, reasonOk } from './Modal';
import { ErrorState, Loading } from './States';

export interface OperationIntent {
  draft: OperationDraft;
  title: string;
  /** What happens, in words, given the preview (e.g. room power names the room and what goes dark). */
  describe: (preview: OperationT) => ReactNode;
  confirmLabel: string;
  danger?: boolean;
}

function AffectsList({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="mt-3">
      <h3 className="!my-1 sub">
        {label} ({items.length})
      </h3>
      <ul className="mono max-h-40 overflow-auto border border-line rounded-ctl p-2 m-0 list-none" tabIndex={0} aria-label={`${label} affected`}>
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

export function StepList({ op }: { op: Pick<OperationT, 'steps'> }) {
  if (op.steps.length === 0) return <p className="sub">No steps reported.</p>;
  return (
    <ol className="m-0 pl-0 list-none text-s">
      {op.steps.map((s, i) => (
        <li key={`${s.name}-${i}`} className={s.status === 'failed' ? 'text-err' : s.status === 'passed' ? '' : 'text-text-2'}>
          <span aria-hidden="true" className="inline-block w-5">
            {STEP_GLYPH[s.status]}
          </span>
          {s.name.replace(/_/g, ' ')} <span className="sub">· {s.status}</span>
          {s.at ? <span className="sub"> · {formatTime(s.at, new Date(), true)}</span> : null}
          {s.detail ? <span className="sub"> · {s.detail}</span> : null}
        </li>
      ))}
    </ol>
  );
}

export function OperationResult({ op }: { op: OperationT }) {
  const caps = op.result?.captures ?? [];
  return (
    <>
      {caps.length > 0 && (
        <div className="grid grid-cols-2 gap-2 mt-3">
          {caps.map((c) => (
            <figure key={c.id} className="m-0">
              <img src={`/api/v1/captures/${encodeURIComponent(c.id)}`} alt={`Capture of ${c.output}`} width={c.width} height={c.height} className="w-full h-auto border border-line" />
              <figcaption className="sub mono">{c.output}</figcaption>
            </figure>
          ))}
        </div>
      )}
      {op.result?.bundle && (
        <p className="sub">
          Diagnostics bundle: <span className="mono">{op.result.bundle}</span>
        </p>
      )}
    </>
  );
}

/**
 * Preview → confirm with reason → run → follow steps. The preview is fetched first and lists every output, panel and
 * wall the action touches; the real call reuses the same idempotency key.
 */
export function OperationDialog({ intent, onClose }: { intent: OperationIntent; onClose: () => void }) {
  const qc = useQueryClient();
  const key = useMemo(newIdempotencyKey, []);
  const [reason, setReason] = useState('');
  const [opId, setOpId] = useState<string | null>(null);

  const preview = useQuery({
    queryKey: ['preview', key],
    queryFn: () => previewOperation(intent.draft, key),
    retry: false,
    staleTime: Infinity,
    gcTime: 0
  });

  const run = useMutation({
    mutationFn: () => runOperation(intent.draft, key, reason),
    onSuccess: (op) => {
      qc.setQueryData(operationQuery(op.id).queryKey, op);
      setOpId(op.id);
    }
  });

  const live = useQuery({
    ...operationQuery(opId ?? '-'),
    enabled: !!opId,
    refetchInterval: (q) => (q.state.data && isTerminal(q.state.data.status) ? false : 1000)
  });
  const op = live.data ?? run.data;
  const done = op ? isTerminal(op.status) : false;
  useEffect(() => {
    if (!done) return;
    // Let state, events and the operations list catch up.
    void qc.invalidateQueries({ queryKey: ['state'] });
    void qc.invalidateQueries({ queryKey: ['operations'] });
    void qc.invalidateQueries({ queryKey: ['events'] });
  }, [done, qc]);

  return (
    <Modal title={intent.title} onClose={onClose} wide>
      {!op && (
        <>
          {preview.isPending && <Loading label="Asking the controller what this affects" />}
          {preview.error && <ErrorState error={preview.error} title="The preview failed, so nothing can run." onRetry={() => preview.refetch()} />}
          {preview.data && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (reasonOk(reason)) run.mutate();
              }}
            >
              <div className="text-s">{intent.describe(preview.data)}</div>
              <p className="sub mt-2">From the operation preview. Nothing has run yet.</p>
              <AffectsList label="Outputs" items={preview.data.affects.outputs} />
              <AffectsList label="Panels" items={preview.data.affects.panels} />
              <AffectsList label="Walls" items={preview.data.affects.walls} />
              {preview.data.affects.outputs.length + preview.data.affects.panels.length + preview.data.affects.walls.length === 0 && (
                <p className="sub">The preview lists no outputs, panels or walls.</p>
              )}
              {preview.data.steps.length > 0 && (
                <>
                  <h3 className="!mb-1">Steps and checks</h3>
                  <StepList op={preview.data} />
                </>
              )}
              <ReasonField value={reason} onChange={setReason} />
              {run.error && <ErrorState error={run.error} title="Not started." />}
              <div className="flex gap-2 justify-end">
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" className={`btn ${intent.danger ? 'danger' : 'primary'}`} disabled={!reasonOk(reason) || run.isPending}>
                  {run.isPending ? 'Starting…' : intent.confirmLabel}
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {op && (
        <>
          <p className="sub mono">{op.id}</p>
          <div aria-live="polite" role="status" className={`banner ${op.status === 'succeeded' ? 'info' : done ? 'err' : 'info'}`}>
            <strong>{STATUS_LABEL[op.status]}.</strong> {progressText(op).replace(/^[^.]*\.\s?/, '')}
          </div>
          <StepList op={op} />
          <OperationResult op={op} />
          {live.error && <ErrorState error={live.error} title="Could not read the operation's progress." onRetry={() => live.refetch()} />}
          {!done && <p className="sub mt-3">Closing this does not stop the operation. It stays on the Operations page.</p>}
          <div className="flex justify-end mt-4">
            <button type="button" className="btn primary" onClick={onClose}>
              {done ? 'Close' : 'Close and keep running'}
            </button>
          </div>
        </>
      )}
      {run.error && !preview.data && <p className="sub">{describeError(run.error)}</p>}
    </Modal>
  );
}
