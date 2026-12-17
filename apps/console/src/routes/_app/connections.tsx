import type { Connection } from '@ove/facility-api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';

import { Modal } from '~/components/Modal';
import { Empty, ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { del, describeError, seg } from '~/lib/api';
import { ago, formatTime } from '~/lib/format';
import { useNow } from '~/lib/hooks';
import { connectionsQuery, meQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/connections')({
  head: () => ({ meta: [{ title: 'Connections · OVE-HWM' }] }),
  component: ConnectionsPage
});

type ConnectionT = z.infer<typeof Connection>;

function ConnectionsPage() {
  const me = useQuery(meQuery);
  const q = useQuery(connectionsQuery);
  const qc = useQueryClient();
  const now = useNow(60_000);
  const admin = hasRole(me.data, ['administrator']);
  const [revoking, setRevoking] = useState<ConnectionT | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const self = me.data?.person.id;

  return (
    <>
      <h2>Connections</h2>
      <p className="sub">
        Apps that may act for a person, such as Vizzy Operations. Revoking takes effect at the app's next call.
        {admin ? ' As an Administrator you see everyone’s connections.' : ' You see your own connections.'}
      </p>
      <div aria-live="polite" role="status">
        {notice && <p className="banner info">{notice}</p>}
      </div>
      {q.isPending ? (
        <Loading label="Loading connections" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.length === 0 ? (
        <Empty>No apps are connected{admin ? '' : ' for you'}.</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">App</th>
              <th scope="col">Connected</th>
              <th scope="col">Last used</th>
              <th scope="col">Refresh expires</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {q.data.map((c) => (
              <tr key={c.id}>
                <td className="mono">{c.person === self ? 'You' : c.person}</td>
                <td className="mono">{c.client}</td>
                <td>{formatTime(c.granted_at)}</td>
                <td>{c.last_used ? ago(c.last_used, now) : 'Never'}</td>
                <td>{formatTime(c.refresh_expires_at)}</td>
                <td>
                  {(admin || c.person === self) && (
                    <button type="button" className="btn" onClick={() => setRevoking(c)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {revoking && (
        <Revoke
          c={revoking}
          self={revoking.person === self}
          onClose={() => setRevoking(null)}
          onDone={() => {
            setNotice(`Revoked ${revoking.client}${revoking.person === self ? '' : ` for ${revoking.person}`}.`);
            setRevoking(null);
            void qc.invalidateQueries({ queryKey: ['connections'] });
          }}
        />
      )}
    </>
  );
}

function Revoke({ c, self, onClose, onDone }: { c: ConnectionT; self: boolean; onClose: () => void; onDone: () => void }) {
  const m = useMutation({ mutationFn: () => del(`/connections/${seg(c.id)}`), onSuccess: onDone });
  return (
    <Modal title={`Revoke ${c.client}`} onClose={onClose}>
      <p className="text-s">
        {c.client} can no longer act for {self ? 'you' : c.person} from its next call. Its tokens stop working; to use it again, {self ? 'you' : 'they'} connect again from the app.
      </p>
      {m.error && (
        <p className="banner err" role="alert">
          {describeError(m.error)}
        </p>
      )}
      <div className="flex gap-2 justify-end mt-4">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn danger" onClick={() => m.mutate()} disabled={m.isPending}>
          Revoke
        </button>
      </div>
    </Modal>
  );
}
