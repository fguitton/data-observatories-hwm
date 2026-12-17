import {
  Alert,
  AllowedActions,
  AuditRecord,
  Client,
  Configuration,
  ConfigurationChange,
  Connection,
  EnrolledMachine,
  Enrolment,
  Event,
  Frame,
  Grant,
  Hold,
  Me,
  Node,
  Operation,
  Panel,
  Person,
  Room,
  Site,
  StateSnapshot,
  Transition,
  Wall,
  WallMapping,
  WallSetup
} from '@ove/facility-api';
import { queryOptions } from '@tanstack/react-query';
import { z } from 'zod';

import { ApiError, get, getAll, getPage, type Query, seg } from './api';

export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: ({ signal }) => get('/me', Me, undefined, signal),
  staleTime: 30_000,
  retry: false
});

export const allowedQuery = (q: { wall?: string; room?: string } = {}) =>
  queryOptions({
    queryKey: ['allowed', q],
    queryFn: ({ signal }) => get('/me/allowed-actions', AllowedActions, q, signal),
    staleTime: 15_000
  });

export const sitesQuery = queryOptions({ queryKey: ['sites'], queryFn: () => getAll('/sites', Site), staleTime: 60_000 });
export const roomsQuery = queryOptions({ queryKey: ['rooms'], queryFn: () => getAll('/rooms', Room), staleTime: 60_000 });
export const wallsQuery = queryOptions({ queryKey: ['walls'], queryFn: () => getAll('/walls', Wall), staleTime: 60_000 });
export const wallQuery = (id: string) =>
  queryOptions({ queryKey: ['wall', id], queryFn: ({ signal }) => get(`/walls/${seg(id)}`, Wall, undefined, signal), staleTime: 60_000 });
export const roomQuery = (id: string) =>
  queryOptions({ queryKey: ['room', id], queryFn: ({ signal }) => get(`/rooms/${seg(id)}`, Room, undefined, signal), staleTime: 60_000 });
export const nodeQuery = (id: string) =>
  queryOptions({ queryKey: ['node', id], queryFn: ({ signal }) => get(`/nodes/${seg(id)}`, Node, undefined, signal), staleTime: 300_000 });
export const panelQuery = (id: string) =>
  queryOptions({ queryKey: ['panel', id], queryFn: ({ signal }) => get(`/panels/${seg(id)}`, Panel, undefined, signal), staleTime: 300_000 });

export const stateQuery = (q: { site?: string; room?: string; wall?: string } = {}) =>
  queryOptions({
    queryKey: ['state', q],
    queryFn: ({ signal }) => get('/state', StateSnapshot, q, signal),
    // The stream keeps it fresh; poll slowly as a fallback when the stream is down.
    refetchInterval: 30_000
  });

export const scheduleQuery = (q: { room?: string; from?: string; to?: string }) =>
  queryOptions({ queryKey: ['schedule', q], queryFn: ({ signal }) => get('/schedule', z.array(Transition), q, signal) });

export const holdsQuery = (room?: string) =>
  queryOptions({ queryKey: ['holds', room ?? null], queryFn: ({ signal }) => get('/holds', z.array(Hold), { room }, signal), refetchInterval: 60_000 });

export const operationQuery = (id: string) =>
  queryOptions({ queryKey: ['operation', id], queryFn: ({ signal }) => get(`/operations/${seg(id)}`, Operation, undefined, signal) });

/** One page of a cursor-paged list; the cursor is part of the key so Previous/Next are cached. */
export const pageQuery = <T extends z.ZodType>(name: string, path: string, item: T, q: Query, cursor: string | null) =>
  queryOptions({
    queryKey: [name, q, cursor],
    queryFn: ({ signal }) => getPage(path, item, { ...q, cursor }, signal)
  });

export const operationsPage = (q: Query, cursor: string | null) => pageQuery('operations', '/operations', Operation, q, cursor);
export const eventsPage = (q: Query, cursor: string | null) => pageQuery('events', '/events', Event, q, cursor);
export const alertsPage = (q: Query, cursor: string | null) => pageQuery('alerts', '/alerts', Alert, q, cursor);
export const auditPage = (q: Query, cursor: string | null) => pageQuery('audit', '/audit', AuditRecord, q, cursor);
export const peoplePage = (q: Query, cursor: string | null) => pageQuery('people', '/people', Person, q, cursor);

export const peopleAllQuery = queryOptions({ queryKey: ['people', 'all'], queryFn: () => getAll('/people', Person) });
export const grantsQuery = queryOptions({ queryKey: ['grants'], queryFn: () => getAll('/grants', Grant) });
export const clientsQuery = queryOptions({ queryKey: ['clients'], queryFn: () => getAll('/clients', Client) });
export const connectionsQuery = queryOptions({ queryKey: ['connections'], queryFn: () => getAll('/connections', Connection) });

/** Live frames of a wall's outputs (metadata; images are fetched by URL). Kept current by the state stream. */
export const framesQuery = (wall: string) =>
  queryOptions({
    queryKey: ['frames', wall],
    queryFn: ({ signal }) => get('/frames', z.object({ items: z.array(Frame) }), { wall }, signal),
    staleTime: 60_000
  });

/** Image URL of an output's frame; `version` makes a new image a new URL, so the browser never shows an old one. */
export const frameImageUrl = (output: string, version: number, size: 'preview' | 'full' = 'preview') =>
  `/api/v1/frames/${encodeURIComponent(output)}/image?${size === 'full' ? 'size=full&' : ''}v=${version}`;

/** A wall's setup in progress, or null when there is none. Polled so two admins see each other's moves. */
export const wallSetupQuery = (wall: string) =>
  queryOptions({
    queryKey: ['wall-setup', wall],
    queryFn: async ({ signal }) => {
      try {
        return await get(`/walls/${seg(wall)}/setup`, WallSetup, undefined, signal);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
    refetchInterval: 4000
  });

export const wallMappingQuery = (wall: string) =>
  queryOptions({ queryKey: ['wall-mapping', wall], queryFn: ({ signal }) => get(`/walls/${seg(wall)}/mapping`, WallMapping, undefined, signal) });

/** Frames of every output the user can read: machines in setup may not be on the wall yet. */
export const allFramesQuery = queryOptions({
  queryKey: ['frames', '*'],
  queryFn: ({ signal }) => get('/frames', z.object({ items: z.array(Frame) }), undefined, signal),
  refetchInterval: 3000
});

/** Machines waiting for enrolment, polled: a new one appears when it connects. */
export const enrolmentsQuery = queryOptions({
  queryKey: ['enrolments'],
  queryFn: ({ signal }) => get('/enrolments', z.object({ items: z.array(Enrolment) }), undefined, signal),
  refetchInterval: 4000
});

export const machinesQuery = queryOptions({
  queryKey: ['machines'],
  queryFn: ({ signal }) => get('/machines', z.object({ items: z.array(EnrolledMachine) }), undefined, signal)
});

export const configurationQuery = queryOptions({ queryKey: ['configuration'], queryFn: ({ signal }) => get('/configuration', Configuration, undefined, signal) });
export const configurationHistoryQuery = queryOptions({
  queryKey: ['configuration', 'history'],
  queryFn: ({ signal }) => get('/configuration/history', z.object({ items: z.array(ConfigurationChange) }), undefined, signal)
});
