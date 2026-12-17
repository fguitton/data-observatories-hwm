# 13 · Delivery plan, tests and acceptance

Sizes are engineer-weeks for one experienced engineer per stream (X7). **Owners:** OVE is the fork's maintainers; IT is network, PKI, imaging and hosting; AV is Estates and the AV contractor; PO is the product owner.

## Phases

| Phase | Work | Size | Owner | Exit (acceptance) |
|---|---|---|---|---|
| **0. Contain** (on the deployed fork, now) | Firewall port 3334 to the bridge; confirm every node is paired; rotate the bridge key and stop sending it to nodes; disable `execute`; fix `register`; turn off the Socket.IO admin UI; fix K2 and L6; add crash, load-failure and console handlers that write to standard output under a service unit | 2–3 | OVE, IT | Critical review findings closed or blocked; local crash logs on every node |
| **1. Design and spikes** | Answer blocking questions (14-open-questions.md). Spikes: compositor and per-output capture; DevTools pipe from Bun on a real node with a real Vizzy wall page (X10, X12); Wake-on-LAN and mTLS from Bun; MongoDB time-series load (X13). Freeze the contract v1.0, spec schemas, CA plan, VLAN plan | 3–4 | OVE, IT, PO | Signed-off contract and schemas; spike report with pass or fallback for each item |
| **2. Node platform** | Image, kiosk units, policies, supervisor (session, spec, observed state, DevTools, journald, telemetry buffer, operations, enrolment screen), update rings and rollback | 5–7 | OVE, IT | One column runs 7 days from specs with no manual action; a crash and a console error reach the store within 1 minute; a re-imaged node rejoins with only a Git change |
| **3. Controller and site bridge** | Desired-state reader and validator; spec derivation and signing; sessions; acknowledgements and drift; operations with preview and checks; schedule and holds; alerts and email; people, grants, clients, connections, OAuth; audit; the full facility API. Site bridge: transport, admission, drivers (Wake-on-LAN, MDC, PJLink, plus vendors in Q28), reachability, caches, room power sequences, pair failover | 9–12 | OVE | Simulated site passes the contract tests; one real room off and on with the controller stopped; one site runs a day with its wide-area link cut |
| **4. Telemetry** | Ingest service, time-series collections, retention, redaction checks, access rules, correlation by position and annotation | 2–3 | OVE, IT | Queries by position, time and annotation work across a reboot; ingest holds peak load (X13) |
| **5. Simulators and rig** | Driver simulators (MDC, PJLink, vendor, Wake-on-LAN, legacy client); simulated node with virtual outputs and a test page that logs, throws and crashes on cue; simulated site (16 nodes, 64 outputs) in CI; fault tests; bench with one spare node and one panel per model | 3–4 | OVE | Runs on every change to controller, bridge or supervisor |
| **6. HWM console** | All pages in 11-console.md | 2–4 | OVE | Console acceptance in 11-console.md, with Vizzy stopped |
| **7. Legacy adapter and importer** | 10-transition.md §3 and §6 | 2–3 | OVE | Contract tests on the legacy simulator; one real legacy node managed through the API |
| **8. Roll-out and retire** | Runbook in 10-transition.md §7, site by site; remove the adapter; close port 3334 | 3–5 | OVE, IT, AV | No node runs `ove-client`; `ove-bridge` and the `ove-core` hardware path switched off |

**Total:** about 31–45 engineer-weeks for OVE and IT. Vizzy's own Operations work (8–12) is separate. Phases 2–7 overlap after Phase 1. Each extra panel vendor driver: 1–2 weeks once the protocol is known.

## Test strategy

| Level | What | Where |
|---|---|---|
| Unit | Schemas, spec derivation, signing, drift, grants, redaction, driver frame parsing | `bun test`, every commit |
| Contract | Every route and stream against `@ove/facility-api`; the legacy simulator's forbidden routes; the `[vizzy-context]` annotation pass-through | CI |
| Simulation | Simulated site end to end: specs, acks, drift, operations with checks, schedule, holds, alerts, telemetry, people and connections | CI, every change |
| Fault | Controller down; bridge down; one of a bridge pair down; wide-area link cut; ingest down; clock skew; full buffers; a spec that fails to apply; a node re-imaged mid-roll-out; a revoked person mid-action | CI nightly |
| Boundary | Limits at limit−1, limit, limit+1: targets per operation (256), events per page (500), message size (8 KB), rate per output (50/s), buffer caps, series window | CI |
| Security | mTLS rejection of unknown certificates; signature rejection of tampered specs and operations; scope and grant checks on every route; no listening ports on nodes; the bridge cannot read node sessions | CI and a review before Phase 8 |
| Console | Playwright journeys from 11-console.md; axe accessibility checks | CI |
| Hardware | Bench: one node, one panel per model, one projector | Before each ring |

## Definition of done for the delivery

1. The facility API v1 and its package are published, with a changelog and a staging controller on a simulated site.
2. Every phase exit above is met and recorded.
3. Vizzy's contract tests pass against staging.
4. Runbook steps 0–8 completed on the first site, with rollback rehearsed once.
5. The legacy adapter is either removed or has a dated removal plan per 10-transition.md §4.
6. Operations documentation for IT: certificates, backups of the controller database and the desired-state repository, bridge replacement, image release, on-call alerts.

## Risks

| Risk | Mitigation |
|---|---|
| A hotfix in Phase 0 breaks a live wall | Change one node first; keep the old binary |
| DevTools cannot see console from Vizzy's sandboxed frames (X10), or capture per output fails | Spike before committing; Vizzy's own diagnostics cover frame errors anyway |
| Bun fails a spike item (X12) | Node 26+, same code |
| IT's imaging tool does not fit a kiosk | Agree in Phase 1; fall back to the Debian image with the same units |
| The site bridge is a single point of control failure | A pair per site where it matters; nodes keep cached specs; the bridge keeps the schedule |
| A relay or bridge misses a power-on | Alert `missed_power_transition`; a pair |
| MongoDB time series too slow (X13) | ClickHouse |
| Console logs hold personal or project data | Redaction on the node; Engineer role only; retention agreed (Q8) |
| No one owns OVE-HWM after delivery (Q2) | Decide before Phase 2 |
| Vizzy screens lose identity on re-imaging | Keep or migrate output profiles; plan re-enrolment with the Vizzy team (10-transition.md §7) |
