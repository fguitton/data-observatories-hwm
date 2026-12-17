# 10 · Transition: the removable legacy layer and the migration runbook

## 1. Recommendation

**Build the legacy layer, but only towards the nodes.** Ship a removable **legacy node adapter** inside the site bridge. It lets OVE-HWM manage nodes still running `ove-client` through the same facility API, so that:

- the old `ove-bridge` and the `ove-core` hardware path can be switched off on a site's first day, not after its last node;
- panels, projectors, Wake-on-LAN and the schedule move to OVE-HWM's own drivers at once, so two systems never fight over the same panel;
- Vizzy Operations sees one API and one wall from the start, with legacy outputs clearly marked;
- nodes are re-imaged by ring (one node, one column, one wall), each with an easy rollback.

**Do not build compatibility towards `ove-core` or `ove-core-ui`** (§5).

The adapter is deleted when the last legacy node is gone (§4).

## 2. What exists today

| Fact | Evidence |
|---|---|
| `ove-client` serves a REST API on port 3334 under `/api/v1` | `ove:apps/ove-client/src/server.ts:63`; `ove:apps/ove-client/src/env.ts:43` |
| The bridge calls it with `Authorization: Bearer <AUTH.API_KEY>`, the bridge's own `ove-core` login | `ove:apps/ove-bridge/src/features/hardware/node-service.ts:36-41` (review finding A2) |
| 25 commands, listed below | `ove:libs/ove-types/src/lib/hardware/service.ts:75-402` |
| Inventory and schedule are in the bridge's `config.json` | `ove:apps/ove-bridge/config/config.example.json` |
| Device fields: `id`, `description`, `host`, `port`, `protocol`, `type` (`node`, `mdc`, `pjlink`), `mac`, `tags`, `auth` | `ove:libs/ove-types/src/lib/hardware.ts:86-98`. The example file writes `ip`, not `host`: the importer accepts both |

## 3. The legacy node adapter

### Where and when

- A module of the site bridge (`apps/legacy-adapter`), loaded only when the bridge spec lists at least one node with `management: legacy`.
- A node is legacy when its desired-state file says `management: legacy`. It switches to `supervisor` when it is re-imaged and enrolled.

### Preconditions (MUST, before any site uses it)

1. Review Phase 0 containment is done on that site: port 3334 reachable only from the bridge host; `execute` disabled on the deployed client; the Socket.IO admin UI off.
2. A **new legacy-only key**, unrelated to any `ove-core` credential, is set on each legacy client. The old bridge key is revoked in `ove-core`.
3. The old `ove-bridge` is stopped on that site. Only one system drives the nodes and panels.

### Mapping

| Facility API | Legacy call | Notes |
|---|---|---|
| `NodeState.connected`, `last_seen` | `GET /status` every 15 s | `connected` = HTTP 200 within 3 s |
| `NodeState` CPU, memory, temperature, uptime | `GET /info` | Where the client reports them; otherwise `null` |
| `OutputState.browser.running` | `GET /browsers` | Matched to outputs by `displayId` → connector, from the importer's mapping |
| `OutputState.browser.loaded`, `crashes_24h`, `last_error` | none | `null`. Legacy nodes have no crash or load capture |
| Output URL desired state | `GET /browsers/config`, then `POST /browsers/config` and `POST /browsers` | **The adapter reconciles**: every 60 s it compares the client's browser config with the spec's URLs and corrects it. `ove-client`'s own reconciliation is not trusted (review R1–R6) |
| `reboot` | `POST /reboot` | Checks `node_connected` by polling `/status` |
| `reload_output` | `POST /browsers/{browserId}/reload` | |
| `restart_output` | `DELETE /browsers`, then `POST /browsers` | Restarts every output on the node: `preview` lists them all |
| `capture` | `POST /screenshot` | Scaled by the adapter to the requested size |
| `wake` | none | The bridge's native Wake-on-LAN |
| `identify` | none | Step `skipped`, detail `legacy node` |
| `diagnostics_bundle` | none | Bundle holds state and operations only |
| Panels and projectors | none | Native drivers from day one. Legacy `mdc` and `pjlink` devices are imported as panels |
| Telemetry | none | Legacy nodes produce state events only |

**Never called:** `/execute`, `/shutdown`, `/start`, `/volume`, `/source`, `/mute`, `/unmute`, `/audio/*`, `/video/*`, `/reconciliation/state`, `/live`, `register` or any pairing route.

### Contract marking

- `Node.legacy` and `NodeState.legacy` are `true` for legacy nodes. Vizzy and the console show *Legacy node: limited diagnostics*.
- These two fields exist only for the transition. They are documented as **removed in API v2**. Clients MUST NOT build features that depend on them beyond the label.

### Tests

- A legacy client simulator in `tooling/sim` serving the 25 routes with recorded responses.
- Contract tests: each mapped operation, each `null` field, the never-called list (the simulator fails the test on any forbidden route).
- One real legacy node on the bench.

## 4. Removal

| Step | Condition |
|---|---|
| Freeze | No new node may be set to `management: legacy` |
| Remove from a site | No legacy node on that site for 30 days. The bridge spec stops loading the adapter |
| Delete the code | No legacy node on any site for 30 days. Delete `apps/legacy-adapter`, its simulator, tests and the importer's live-query mode. Remove `management: legacy` from the desired-state schema |
| Contract | `legacy` fields stay `false` until API v2, then go |
| Close | Port 3334 closed on the facility VLAN; legacy keys deleted; `ove-client` packages removed from IT's tools |

## 5. Why no compatibility towards `ove-core`

- Its hardware path is unsafe to keep: any signed-in user can impersonate a bridge (review K1–K4), log routes need no admin (L6), and it relays commands rather than holding state (§3.4).
- Its only consumer is `ove-core-ui`'s hardware, logs and sockets pages, which are retired and replaced by Vizzy Operations and the HWM console (decision 18).
- Keeping it would mean a second, imperative API with `…All` twins next to the declarative one: the six-layer type stack the review measured (§3.16).
- **Check first (Q22):** confirm no other tool or script calls `ove-core`'s hardware routes. If one does, port it to facility API v1; do not add a compatibility endpoint.

## 6. Importer (one-off, not a compatibility layer)

`tooling/import-legacy` reads one `ove-bridge` `config.json` and, optionally, each live legacy client's browser config through the adapter. It writes **draft** desired-state YAML for review:

| From | To |
|---|---|
| `AUTH.BRIDGE_NAME` | `sites/<site>.yaml` (name only; new certificate) |
| `HARDWARE.DEVICES` with `type: node` | `nodes/<id>.yaml` with `management: legacy`, MAC, IP or host |
| `type: mdc`, `type: pjlink` | panels in `rooms/<room>.yaml`; `auth.password` → a secret in the controller, never in Git |
| `tags` | a list for a person to map to rooms and walls. Tags are free text; no automatic mapping |
| Each client's browser config (`displayId`, `url`) | outputs. If the URL is a Vizzy wall URL, `w`, `c`, `r` fill the wall position |
| `POWER_MODE.SCHEDULE` (`wake`, `sleep`, weekday flags) | the room's schedule, flagged for confirmation |

The importer never writes to Git itself. A person reviews and commits.

## 7. Migration runbook, per site

| Step | Action | Check | Rollback |
|---|---|---|---|
| 0 | Phase 0 containment on the deployed fork | Review §9 Phase 0 exit | n/a |
| 1 | Inventory: run the importer; a person completes rooms, walls, positions, panels; commit | Every screen position has an output; every panel has a protocol | Discard the branch |
| 2 | Install the site bridge (pair if needed). Enrol it | Bridge connected; topology visible in the console | Remove it; nothing changed on the floor |
| 3 | Rotate the legacy key on each node; load it as a bridge secret | Adapter reads `/status` on every node | Restore the old key |
| 4 | **Cut-over window** (out of hours): stop `ove-bridge`; enable the adapter and native panel drivers in the bridge spec | All nodes `connected`; panels report power and input; schedule shows the next transitions | Stop the adapter and drivers; start `ove-bridge` |
| 5 | Run one manual room off and on from the console | Each step's check passes | As step 4 |
| 6 | Connect Vizzy (read-only pilot) | Operations shows every position; legacy outputs labelled | Remove Vizzy's client |
| 7 | Re-image ring 1: one node. Set `management: supervisor` | Node acknowledges its spec; outputs load; crashes and console reach the store; Vizzy screen keys survive a reboot | Restore the node's old image; set `management: legacy` |
| 8 | Ring 2: one column. Ring 3: one wall. Ring 4: the site | Same checks per node; no wall-wide regression for 7 days per ring | Per node, as step 7 |
| 9 | Remove the adapter from the site (§4) | No legacy node for 30 days | n/a |

**Each Vizzy screen must keep its identity.** Before re-imaging a node, export each output's browser profile or plan re-enrolment of those Vizzy devices with the Vizzy team. A re-imaged node with fresh profiles makes every screen a *pending* device in Vizzy until an admin approves it.

## 8. If the implementer prefers no legacy layer

That is acceptable only with a written reason and this plan instead:

- Each site cuts over in one window: every node re-imaged, the bridge installed and panels moved in the same window.
- Rollback is a full restore of every node's old image and `ove-bridge`, so images and configuration must be captured first.
- During the window the walls are dark. For the Observatory's 16 × 4 wall that is one long out-of-hours window per wall, with spare nodes on hand.
- Vizzy's read-only pilot cannot start until the site is fully migrated.
- The importer and steps 0–2 and 5–6 of the runbook still apply.

*Opinion:* the adapter costs about 2 weeks and removes the big-bang risk. Build it.
