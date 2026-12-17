# 07 · Site bridge

## Why it exists

Today's `ove-bridge` opens two outbound Socket.IO connections to `ove-core` (`ove:apps/ove-bridge/src/features/bridge/routes.ts:19`; `ove:apps/ove-bridge/src/features/hardware/hardware-controller.ts:25`). It drives nodes over HTTP and panels over MDC and PJLink on the LAN, and stands for one observatory. Those three jobs remain:

1. Join a private hardware network to a controller that may run elsewhere, with outbound connections only.
2. Speak the LAN protocols.
3. Give each observatory one identity.

Everything else about today's bridge is replaced: it held desired state in a short-lived worker, executed imperative commands, and gave nodes its own `ove-core` key.

## Duties

| Duty | Requirement |
|---|---|
| **Transport** | Accept node connections on the hardware network. Carry them to the controller over one outbound mutually authenticated connection. Each node's TLS session passes through untouched (*opinion:* multiplexed streams over one WebSocket, each stream an opaque byte pipe). Control has priority over telemetry |
| **Admission** | Accept only nodes listed in its spec (MAC and certificate fingerprint). Drop the rest and report |
| **LAN drivers** | Wake-on-LAN; MDC with full frame parsing and per-panel IDs; PJLink class 1 with authentication and the no-password greeting; vendor drivers for the panels actually installed (Q28). Each driver has a simulator |
| **Reachability** | Check whether each node answers on the network (ARP or ICMP) and report it. This is the `node_reachable` check |
| **Panel reconciliation** | Keep panels at their desired power and input, respecting the manual-change grace (Q7) |
| **Schedule** | Run the cached schedule and power sequences, 14 days ahead, with no controller |
| **Caches** | Each node's last signed spec, served on reconnect; a mirror of image updates; a telemetry buffer for when the wide-area link is down |
| **Operations** | Execute only operations signed by the controller |
| **Identity** | One certificate per site, plus one per bridge instance |

## Does not

- hold desired state or decide anything;
- sign specs or operations;
- accept connections from outside the hardware network;
- see inside node control sessions;
- carry Vizzy content. Wall browsers reach Vizzy directly through IT's firewall;
- share a process, account or credential with Vizzy's on-site services, even on the same hardware.

## Placement

- One bridge per site; a pair where a missed power-on is not acceptable (Q17). In a pair, one is active for panel control and schedule (lease held at the controller, with a local fallback timeout); both carry transport.
- It needs a foot in each room's network segment for Wake-on-LAN, unless IT routes directed broadcasts (Q16). Otherwise a **relay** (same binary, relay mode) sits in that room and does only Wake-on-LAN and panel drivers there.

## Room power sequences

| Sequence | Steps |
|---|---|
| Room on | Wake nodes (staggered) → wait for supervisors to report, with a deadline → panels on (staggered) → set inputs → report |
| Room off | Tell supervisors to blank outputs → panels off → nodes off through their supervisors → report |

Each step is a check in the operation's result. A missed scheduled transition raises `missed_power_transition`.

## Legacy mode

During transition the bridge also hosts the removable legacy adapter for nodes still running `ove-client` ([10-transition.md](10-transition.md)).
