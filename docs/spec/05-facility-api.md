# 05 · Facility API v1

The one public interface of OVE-HWM. Vizzy Operations, the HWM console and any automation use it. The schemas are authoritative in [contract/](contract/) (`@ove/facility-api`, Zod 4). This page explains them.

## Conventions

| Topic | Rule |
|---|---|
| Base | `https://<controller>/api/v1` |
| Format | JSON, UTF-8. Times are ISO 8601 in UTC. IDs are lower-case kebab strings, stable for the life of the object |
| Observed values | Every observed value carries `observed_at`. Clients MUST show age when it exceeds the resource's stale threshold |
| Lists | `?cursor=&limit=` (limit ≤ 500). Responses carry `next_cursor` |
| Streams | Server-sent events. Each event has a monotonic `id`; reconnect with `Last-Event-ID`. If the gap is too old, the server sends `reset` and the client re-reads the snapshot |
| Errors | `{ "error": { "code", "message", "details"?, "request_id" } }` with the HTTP status below |
| Rate limits | Per client and per person. `429` with `Retry-After` |
| Versioning | Additive changes are minor versions of the package. Breaking changes need `/api/v2`, served alongside v1 for at least one roll-out window. The controller serves the current and previous minor during a roll-out |

| Code | HTTP | Meaning |
|---|---|---|
| `unauthenticated` | 401 | No or invalid certificate or token |
| `forbidden` | 403 | Authenticated, but no grant or scope covers this target |
| `not_found` | 404 | Unknown ID |
| `invalid` | 422 | Fails the schema. `details` lists fields |
| `conflict` | 409 | Same idempotency key with different content, or a hold that overlaps |
| `unavailable` | 503 | The target or its site is not reachable now. The operation is not queued |
| `rate_limited` | 429 | Too many requests |
| `deadline_exceeded` | 504 | The operation did not finish in time; its status says how far it got |

## Authentication

| Caller | How | Scopes or authority |
|---|---|---|
| Vizzy server | Client certificate per environment | `facility:read`, `console:read`, `operations:delegated` |
| Person via Vizzy | Vizzy's certificate **and** `Authorization: Bearer <person access token>` | The person's grants. Vizzy's scope `operations:delegated` only allows presenting the token |
| Person in the console | Session cookie (better-auth) | The person's grants |
| Automation | Client certificate | Scopes set by an Administrator |

Person tokens come from the authorisation-code flow ([08-users-and-access.md](08-users-and-access.md)): `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`. Access tokens live 15 minutes; refresh tokens 30 days, revocable.

## Resources

### Topology (read)

| Call | Returns |
|---|---|
| `GET /sites`, `GET /sites/{id}` | Site, its bridges and relays, rooms |
| `GET /rooms`, `GET /rooms/{id}` | Room, walls, panels without a wall position |
| `GET /walls`, `GET /walls/{id}` | Grid (`cols`, `rows`, screen size in pixels and millimetres), and one **position** per `{c, r}`: output ID, node, connector, panel ID, panel model |
| `GET /nodes/{id}` | Serial, MAC, IP, model, outputs |
| `GET /panels/{id}` | Model, protocol, serial, inputs available, temperature thresholds |
| `GET /topology/version` | The authored generation. Clients refetch topology when it changes |

### State (read, snapshot and stream)

`GET /state?site=&room=&wall=` returns:

| Object | Fields |
|---|---|
| `OutputState` | `output`, `wall`, `c`, `r`, `enabled`, `browser`: `running`, `loaded`, `url_matches`, `last_error`, `crashes_24h`, `last_crash_at`; `annotations` (opaque, from the page's console marker); `drift[]`; `observed_at` |
| `NodeState` | `node`, `connected`, `last_seen`, `image_version`, `spec`: `desired_generation`, `observed_generation`, `stale`; `uptime_s`, `cpu_pct`, `mem_pct`, `temp_c`, `disk_free_pct`, `clock_offset_ms`; `drift[]`; `observed_at` |
| `PanelState` | `panel`, `reachable`, `power`, `input`, `temp_c`, `errors[]`, `manual_change`: `since`, `grace_until`; `drift[]`; `observed_at` |
| `BridgeState` | `bridge`, `connected`, `version`, `uptime_s`, `wan_ok`, `buffer_bytes`, `observed_at` |
| `WallSummary` | `wall`, `outputs_total`, `outputs_ok`, `attention[]` (each with severity, target, text key, since) |

`GET /state/stream?...` sends `output`, `node`, `panel`, `bridge`, `wall_summary` and `operation` events with the same shapes.

### Series (read)

`GET /series?targets=a,b&metric=temp_c&from=&to=&step=60s` returns `[{target, points: [[time, value]]}]`.

Metrics: `temp_c` (node or panel), `cpu_pct`, `mem_pct`, `connected` (0 or 1), `outputs_loaded`, `crashes`. At most 24 hours per call at one-minute steps; longer windows need larger steps.

### Schedule and holds

| Call | Notes |
|---|---|
| `GET /schedule?room=&from=&to=` | Transitions with source (authored, hold) |
| `GET /holds?room=` | Active and future holds |
| `POST /holds` `{wall, until, reason}` | Needs Room power on the wall's room. `conflict` if it overlaps |
| `DELETE /holds/{id}` | Same grant |

### Operations

`POST /operations`

```json
{
  "kind": "restart_output",
  "targets": ["obs-node-07/DP-1"],
  "params": {},
  "idempotency_key": "6f1c…",
  "reason": "Screen 4 shows a crashed page",
  "preview": false
}
```

- `kind` is one of the kinds in [04-desired-state.md](04-desired-state.md#operations). `params` is a union keyed by `kind`.
- `targets` is always a list. One target or 64 use the same call. There are no `…All` variants.
- `preview: true` executes nothing. It returns `affects` (every output, panel and wall the action would touch) and the checks that will run, so a confirmation dialog can be exact.
- The same `idempotency_key` with the same body returns the existing operation. With a different body it returns `conflict`.

Response and `GET /operations/{id}`:

```json
{
  "id": "op-01J…",
  "kind": "reboot",
  "targets": ["obs-node-07"],
  "affects": { "outputs": ["obs-node-07/DP-1", "obs-node-07/DP-2", "…"], "panels": [], "walls": ["observatory"] },
  "status": "running",
  "steps": [
    { "name": "reboot", "status": "passed", "at": "…" },
    { "name": "node_connected", "status": "pending" },
    { "name": "outputs_loaded", "status": "pending" }
  ],
  "requested_by": { "person": "p-amira", "via": "vizzy-production" },
  "reason": "…",
  "created_at": "…", "finished_at": null, "error": null
}
```

Statuses: `preview` (for `preview: true`), `queued`, `running`, `succeeded`, `failed`, `cancelled`, `deadline_exceeded`. Step statuses: `pending`, `passed`, `failed`, `skipped`.

`GET /operations?target=&since=` lists recent operations.

### Captures

`capture` returns, in its result, `captures: [{output, id, width, height, taken_at}]`. `GET /captures/{id}` redirects to a short-lived URL. At most 960 × 540 per output; 480 × 270 is the size Vizzy uses. Rate-limited per wall.

### Events

`GET /events` filters: `site`, `room`, `wall`, `positions` (`c:r` list), `node`, `output`, `panel`, `from`, `to`, `sources` (`console`, `exception`, `load`, `crash`, `kernel`, `gpu`, `display`, `panel`, `operation`, `spec`, `drift`, `alert`, `audit`), `min_level`, `annotation` (`<key>.<field>:<value>`, for example `vizzy-context.launchId:abc`), `text`. Paged.

Each event: `id`, `time`, `source`, `level`, `message`, `site`, `room`, `wall`, `c`, `r`, `node`, `output`, `panel`, `spec_generation`, `annotations`, `producer`, `boot_id`, `seq`, `clock_flagged`.

Console and exception events are returned only to callers with `console:read` (clients) or the Engineer role (people).

`GET /events/stream` takes the same filters as a live tail, with a server limit per client.

### Alerts

| Call | Notes |
|---|---|
| `GET /alerts?state=open|closed&room=` | Alert: `id`, `rule`, `severity`, `targets`, `opened_at`, `closed_at`, `acknowledged_by`, `last_event` |
| `GET /alerts/stream` | Open, update, close |
| `POST /alerts/{id}/acknowledge` | Operator or above |

Rules in v1: node offline; output crash loop; drift unresolved past a threshold; missed scheduled power transition; panel unreachable; disk low; clock offset; bridge offline; wide-area link down.

### People and access

| Call | Who |
|---|---|
| `GET /me` | The person: name, roles, grants |
| `GET /me/allowed-actions?room=&wall=` | Operation kinds the person may run, per target. Vizzy shows only these buttons |
| `GET /people`, `POST /people`, `PATCH /people/{id}` | Administrator |
| `GET /grants`, `POST /grants`, `DELETE /grants/{id}` | Administrator |
| `GET /clients`, `POST /clients`, `PATCH /clients/{id}` | Administrator |
| `GET /connections`, `DELETE /connections/{id}` | The person for their own; Administrator for all |
| `GET /audit?actor=&target=&from=&to=` | Engineer, Administrator |

### Service

`GET /health` (no auth), `GET /version` (API, package and build versions).

## What is not offered

`execute`; arbitrary URLs on outputs; spec edits (Git only); enrolment (Git only); schedule edits other than holds (Git only); raw camera streams; network switch control.

## Mapping to Vizzy Operations

See [12-vizzy-integration.md](12-vizzy-integration.md) for which field feeds which screen.
