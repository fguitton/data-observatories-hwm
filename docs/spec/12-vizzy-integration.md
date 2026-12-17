# 12 · What Vizzy needs

Vizzy is not part of this delivery, but OVE-HWM must serve everything Vizzy's Operations area shows. The Operations prototype is in [reference/operations-prototype/](reference/operations-prototype/) (open `index.html`, then the Operations screens A01–A09; screen code in `screens/administration.js`).

## Field by field

| Screen | Shows | Owner | Facility API |
|---|---|---|---|
| A01, A02 | Walls to scale; what each shows; presenting, signage, idle | Vizzy | — |
| A01, A02 | Screens online; offline screens in place | Both | `state` (`OutputState`, `WallSummary`) joined with Vizzy presence |
| A02, A03 | Running warm, with threshold | OVE-HWM | `PanelState.temp_c`, `NodeState.temp_c`; `Panel.temp_warn_c`, `temp_max_c` |
| A03 | Position, heartbeat over 30 min | Vizzy | — |
| A03 | IP, host, panel model, last seen, temperature | OVE-HWM | `walls/{id}` positions, `nodes/{id}`, `state` |
| A03 | Version | Both | Vizzy player version; `NodeState.image_version`. Two labelled values |
| A03 | Temperature sparkline | OVE-HWM | `series?metric=temp_c` |
| A03 | Reboot, Identify, Replace | Both | `operations` with `preview`; Identify also draws Vizzy's overlay; Replace see G6 |
| A03 | Vizzy gateways, controllers, tablets | Vizzy | — |
| A03 | Recent events per wall | Both | `events?wall=` merged with Vizzy's own |
| A08 | Missed heartbeats, reconnects | Vizzy | — |
| A08 | Reboot, "answers on the network", panel and node events | OVE-HWM | `operations/{id}` steps, `events` |
| A08 | Recovery steps with checks | Both | Operation steps (`node_reachable`, `node_connected`, `outputs_loaded`), then Vizzy's "rejoined in sync" |
| A08 | Alert sent | OVE-HWM | `alerts`, `alerts/stream` |
| A09 | Signage loops | Vizzy | — |
| A09 | Power on and off times; holds | OVE-HWM | `schedule`, `holds` |
| All | Which buttons to show | OVE-HWM | `me/allowed-actions` |

## Six prototype assumptions OVE-HWM cannot meet as designed

The prototype's copy was corrected for all six on 17 December 2026 (the copy in [reference/operations-prototype/](reference/operations-prototype/) includes the fixes). OVE-HWM MUST NOT add features such as switch control to meet the original assumptions without a product decision.

| Gap | Prototype | Fact | Recommendation |
|---|---|---|---|
| G1 | "Power-cycled through switch port 14"; "Switch port 14: link up, no traffic" | Switches are IT's; OVE never touched them | No switch control (Q27). Use `node_reachable` from the bridge. Copy: "Restarted the node", "Node answers on the network" |
| G2 | Rebooting screen 4 leaves screens 1–3 showing | Four screens share a node; a reboot blanks all four | Offer "Restart this screen's browser" per screen. "Reboot node" lists what it blanks, from `preview` |
| G3 | NEC, LG and Samsung panels | OVE speaks Samsung MDC and PJLink only | One driver per vendor installed (Q28) |
| G4 | One temperature per screen | Panel and node temperatures differ | Show the panel's on the screen, the node's on the node |
| G5 | Alert to Teams | Teams needs IT approval | OVE-HWM emails. Teams later, from OVE-HWM |
| G6 | Replace = scan a QR code | Could be a Vizzy device, a node (Git enrolment) or a panel (serial change) | Replace asks which part, and says who acts next |

## Facility mode per wall

Vizzy works on walls without OVE-HWM (decision 19, proposed). Vizzy derives a mode per wall:

| Mode | When | Operations shows |
|---|---|---|
| Managed | The wall is linked to OVE-HWM and data is fresh | Everything above |
| Managed, unreachable | Linked, but reads fail or `observed_at` is stale | Facility data with its age; actions disabled with the reason |
| Plain | Not linked | Presence, Vizzy diagnostics, the expected view labelled *Expected, not captured*; no facility controls |

Previews never come from OVE-HWM. Vizzy renders them on its own servers.

## Contract obligations

| OVE-HWM provides | Vizzy provides |
|---|---|
| `@ove/facility-api` package, versioned, with a changelog | Pins a version; runs contract tests against a staging controller |
| Staging controller with a simulated site for Vizzy's tests | Its client certificate request per environment |
| OAuth client registration for each Vizzy environment | Encrypted storage of person tokens; the connect flow UI |
| Pass-through of the `[vizzy-context]` annotation | The marker on its wall page, versioned, documented |
| Two minor versions served during a roll-out | Upgrades within that window |
