# 01 · Brief

## What to build

**OVE-HWM** is the Observatory's hardware manager, rebuilt. It manages the computers behind each video wall, the panels and projectors, room power and the logs they produce. It replaces the hardware parts of `dsi-icl/next-ove` (`ove-client`, `ove-bridge`, and the hardware routes and pages of `ove-core` and `ove-core-ui`).

It is built from scratch. It must also ship a **removable transition layer** so that sites can move node by node, not in one cut-over ([10-transition.md](10-transition.md)).

## Why

A read-only review of `next-ove` branch `dev` at `d6065366` (30 March 2026) found defects that rule out reuse ([reference/ove-hardware-review.md](reference/ove-hardware-review.md), §3–§4). In short:

- Pairing can be taken over without a PIN. The bridge hands every node the key it uses to sign in to `ove-core`.
- `ove-core` lets any signed-in user impersonate a bridge.
- The client clears browser storage on every window, which would erase each Vizzy screen's identity.
- Desired state lives in a short-lived worker and is mostly lost. Each node's source of truth is a local file rewritten at run time.
- PJLink control fails with and without a password. The updater never runs and nothing is signed.
- Nothing can be debugged after the fact: no crash, console or load-failure capture, and no log shipping that works.
- The management UI has no loading, error or empty states, no audit view, and no tests.

## Goals

1. **Declarative, central desired state.** A node holds only a signed image, its identity and a cached last-known-good spec. Everything else is versioned, acknowledged and checked for drift ([04-desired-state.md](04-desired-state.md)).
2. **Facility API v1** that gives Vizzy Operations every facility fact and action it needs, and nothing Vizzy-specific ([05-facility-api.md](05-facility-api.md)).
3. **Complete without Vizzy.** OVE-HWM has its own people, roles, audit, alerts and a plain console ([08-users-and-access.md](08-users-and-access.md), [11-console.md](11-console.md)).
4. **Diagnosable.** Every crash, load failure, page console line, kernel event and panel error reaches one store, queryable by wall, screen, time and Vizzy launch ([09-telemetry.md](09-telemetry.md)).
5. **Private hardware network.** Each observatory site keeps its hardware network private. One site bridge is the only way in or out ([07-site-bridge.md](07-site-bridge.md)).
6. **Same stack as Vizzy V2** ([03-technology.md](03-technology.md)).
7. **Gradual transition** with a layer that is deleted once the last legacy node is gone ([10-transition.md](10-transition.md)).

## Non-goals

- No content: OVE-HWM never decides what a screen plays. Vizzy does that over its own bus.
- No `execute` or any arbitrary command on nodes.
- No compatibility with the `ove-core` hardware API or `ove-core-ui` hardware pages. They are retired ([10-transition.md](10-transition.md) §5 says why).
- No camera streaming in v1. Camera snapshots only if Q11 allows.
- No network switch control unless IT agrees (Q27).
- No Grafana, Loki, ClickHouse, Prometheus or OpenTelemetry Collector. One stack, no extra services.
- Vizzy's own features (presence, wall diagnostics, previews) are not part of this delivery.

## Fixed decisions

| # | Decision | Source |
|---|---|---|
| D1 | Vizzy Operations is the richest facility UI. OVE-HWM keeps its own plain console, complete without Vizzy | Product decision 18 |
| D2 | OVE-HWM and Vizzy are separate systems: own repositories, databases, accounts, audit and releases | Review §7.12 |
| D3 | Actions from Vizzy carry the person's own OVE-HWM authority. Vizzy's machine identity only reads | Review §7.12 |
| D4 | One site bridge per observatory is the only path between its hardware network and the controller | Product decision 17; review §7.17 |
| D5 | Each node runs a signed, identical image with one Chromium kiosk per output and a small supervisor. Electron is retired | Review §6.1, §7.4 |
| D6 | Same stack as Vizzy V2: Bun, TypeScript, Turborepo, MongoDB, better-auth, Zod 4, TanStack Start | Review §7.13 |
| D7 | Facility API v1 has one schema owner (OVE-HWM), published as one versioned package, and stays content-agnostic | Review §6.5, §7.11 |
| D8 | Walls without OVE-HWM stay fully usable in Vizzy. Previews never depend on OVE-HWM | Proposed decision 19; review §7.14 |

## Keywords

**MUST**, **SHOULD** and **MAY** have their usual meaning: required, expected unless there is a written reason, and optional. Text marked *Opinion* is a recommendation the implementer may challenge with evidence.

## Glossary

| Term | Meaning |
|---|---|
| Site | One observatory: a building or campus area with its own hardware network |
| Room | A space with one or more walls |
| Wall | A grid of screens, addressed by column and row `{c, r}`, counted from 1 |
| Output | One video connector on a node, driving one screen position |
| Node | A computer driving one or more outputs |
| Panel | A display or projector, controlled over MDC, PJLink or a vendor protocol |
| Controller | The central OVE-HWM service: desired state, operations, audit, API |
| Site bridge | The on-site service: transport, LAN protocols, local survival |
| Supervisor | The small program on each node that applies its spec, reads browser diagnostics and runs operations |
| Spec | The signed desired state for one node or one bridge, with a generation number |
| Drift | A difference between spec and observed state, with the time it was first seen |
| Operation | A one-shot act: reboot, restart output, panel power, capture |
| Hold | A runtime override that keeps a wall on past its schedule, with author, reason and expiry |
| Legacy node | A node still running `ove-client` |
