# 02 · Architecture

## Components

```
 College network or hosting                              Observatory site (private hardware network)
 ────────────────────────────                            ─────────────────────────────────────────────
                                                          ┌──────────────── Site bridge (one, or a pair) ───────────────┐
 Vizzy (separate system)                                  │ · node transport: carries each node's own TLS session       │
   · Operations UI                                        │ · LAN drivers: Wake-on-LAN, MDC, PJLink, vendor drivers     │
   · reads with its service certificate ─┐                │ · caches: schedule, power sequences, last signed specs,     │
   · acts with the person's HWM token ───┤                │   image update mirror, telemetry buffer                     │
                                         ▼                │ · one outbound mTLS connection to the controller            │
 ┌──── OVE-HWM controller ─────────────────────┐          └──────────────▲──────────────────────────▲─────────────────┘
 │ desired state (Git + runtime overrides)     │◄── outbound, mTLS ──────┘                          │
 │ specs: derive, sign, deliver, ack, drift    │                                     node sessions  │  MDC / PJLink / WoL
 │ operations · schedule · holds · audit       │                                        (mTLS)      │
 │ people, roles, grants, clients              │                     ┌───────────────┐   ┌──────────┴───┐
 │ facility API v1 (HTTP + streams)            │                     │ Node × N       │   │ Panels,      │
 │ alerts (rule set, email)                    │                     │ · signed image │   │ projectors   │
 └───────┬─────────────────────────────────────┘                     │ · Chromium per │   └──────────────┘
         │                                                           │   output       │
 ┌───────┴──────────┐   ┌────────────────────┐                       │ · supervisor   │
 │ Ingest service   │   │ HWM console        │                       └───────┬───────┘
 │ (separate process│   │ (TanStack Start,   │                               │ HTTPS, direct, through IT's firewall
 │  from control)   │   │  calls the API)    │                               ▼
 └───────┬──────────┘   └────────────────────┘                       Vizzy content origins (not through the bridge)
         ▼
 MongoDB (HWM's own): state, audit, time-series events and metrics
```

| Component | Runs where | Process | Holds state? |
|---|---|---|---|
| Controller | College hosting, or elsewhere (Q26) | OCI image | Yes: MongoDB, Git checkout |
| Ingest service | Next to the controller | OCI image, separate process | Writes to MongoDB only |
| HWM console | Next to the controller | OCI image | No. A client of the API |
| Site bridge | One per site on the hardware network; a pair where needed | Compiled binary in the signed image, bridge mode | Caches only. Never authoritative |
| Room relay | Only in a room whose network segment the bridge cannot reach for Wake-on-LAN | Same binary, relay mode | Caches only |
| Supervisor | Every node | Compiled binary in the signed image | Last-known-good spec, telemetry buffer |
| Desired-state repository | The college's Git hosting | Git | Yes: authored layer |

## Boundaries

### With Vizzy

| Rule | Detail |
|---|---|
| No facility function exists only in Vizzy | Everything Operations can do, the HWM console and API can do |
| OVE-HWM decides who may act | Vizzy never asserts authority on a person's behalf |
| Vizzy holds no facility truth | It caches for display with `observed_at`. It never writes back |
| OVE-HWM knows nothing about Vizzy | No Vizzy types, IDs or URLs in the schema. The `[vizzy-context]` marker passes through as an opaque annotation |
| One public contract | Vizzy depends only on the published `@ove/facility-api` package |

Vizzy's service certificate gets read-only scopes: topology, state, schedule, series, events, alerts, and `console:read` for page console content. Every action carries the acting person's own OVE-HWM access token ([08-users-and-access.md](08-users-and-access.md)).

### Trust

| Party | Proves itself with | Can |
|---|---|---|
| Node | Its own certificate (subject = node ID), key on the node, TPM where possible | Keep one session with the controller; send telemetry |
| Site bridge | Its own certificate (subject = site ID) | Carry node sessions it cannot read; run signed operations on LAN devices |
| Controller | Server certificate; spec signing key | Sign specs and operations |
| Vizzy | One client certificate per environment | Read; present a person's token |
| Person | OVE-HWM sign-in (email code now, college sign-on later) | What their grants allow |

- Specs and operations are signed by the controller. Nodes and bridges verify the signature before acting.
- Node-to-controller mutual TLS runs end to end through the bridge. A compromised bridge can delay or drop traffic, not read or forge it.
- No node or bridge listens for control traffic from outside the hardware network. The supervisor's DevTools link is a pipe, not a port.
- MDC and PJLink have weak or no authentication. Only the bridge (or relay) reaches their ports, on a facility VLAN.

## Data flows

| Flow | From → to | Transport | Notes |
|---|---|---|---|
| Spec delivery | Controller → node, through bridge | WebSocket over end-to-end mTLS | Pushed when the generation rises |
| Acknowledgement, observed state | Node → controller | Same session | Per field: applied or failed with a reason |
| Operations | Controller → node or bridge | Same session | Signed, idempotent, with a deadline |
| Telemetry | Node → bridge buffer → ingest | Batches over mTLS, lower priority than control | Separate from control at the controller |
| Facility API | Vizzy, console → controller | HTTPS, server-sent events or WebSocket for streams | Versioned |
| Desired state authoring | People → Git → controller | Signed, reviewed commits | The controller reads only signed merges |
| Content | Wall browsers → Vizzy | HTTPS and Vizzy's bus | Never through the bridge |

## Failure behaviour

| Down | Still works | Stops |
|---|---|---|
| Vizzy | All facility functions, the HWM console, alerts | Content. Screens show Vizzy's own offline state |
| Controller | Kiosks play from cached specs. The bridge runs the cached schedule and power sequences | Spec changes, operations, holds, the API, enrolment |
| Site bridge (single) | Kiosks from cache. Content plays | Control, Wake-on-LAN, panel control, scheduled power, telemetry upload (buffered on nodes) |
| Wide-area link from the site | Kiosks from cache; the bridge's schedule; buffers | Control from outside, central telemetry |
| Ingest or store | All functions | New diagnostics arrive late; buffers hold to their cap, then drop and count |
| Time source | All functions | Correlation quality. Records over the offset threshold are flagged |

A node with a valid cached spec MUST start every output at boot with no controller. A node with no valid cached spec MUST show a local *Not enrolled* screen with its serial, MAC and certificate fingerprint, and nothing else.

## Scale

A few sites, a few walls each: tens of nodes, about 64 outputs per large wall (X8). One controller and one store are enough. The design concern is **isolation**: grants scoped per site, room or wall; maintenance windows per room; one room's failure or roll-out must not touch another.
