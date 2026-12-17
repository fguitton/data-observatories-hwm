# 04 · Desired state

## Three layers

| Layer | Content | Author | Store |
|---|---|---|---|
| Authored | Sites, rooms, walls, nodes, outputs and connectors, `{c, r}`, panels and their protocols, inputs, policies, schedules, image versions, enrolled certificate fingerprints, warm thresholds per model | IT and room owners, by reviewed commit | Git repository, signed commits |
| Runtime overrides | Holds; a temporary panel input; a panel or output taken out of service. Each has author, reason, expiry | People through the API or console | Controller's MongoDB |
| Derived | One spec per node and per bridge, from the two layers | Controller | Controller's MongoDB, signed |

The controller MUST read only signed commits from the protected branch. A commit that fails validation is rejected whole and reported; the previous generation stays in force.

## Repository layout

```
desired-state/
  sites/<site>.yaml          site, bridge(s), relays, time source, maintenance windows
  rooms/<room>.yaml          room, walls, panels, schedule, manual-change grace
  walls/<wall>.yaml          grid, screen size, output map {c,r} → node + connector, panel per position
  nodes/<node>.yaml          serial, MAC, certificate fingerprint, model, outputs, image ring
  policies/<name>.yaml       Chromium policy sets
  images.yaml                image versions per ring, update windows
  models.yaml                panel and node models: protocol, temperature thresholds, input names
```

Examples are in [examples/desired-state/](examples/desired-state/).

## Node spec

```ts
NodeSpec = {
  schema: 1,
  node: "obs-node-07",
  generation: 42,
  issued_at: "2026-12-17T10:00:00Z",
  image: { target_version: "2026.12.1", update_window: "Sun 02:00-05:00" },
  outputs: [{
    output: "obs-node-07/DP-1",          // stable ID: node + connector
    connector: "DP-1", mode: "1920x1080@60", rotation: 0,
    wall: "observatory", c: 3, r: 1,
    url: "https://vizzy.example/wall/?w=observatory&c=3&r=1",
    profile: "out-dp-1",                  // persistent, never wiped
    policy: "wall-default",
    enabled: true                         // false when taken out of service
  }],
  policies: { "wall-default": { url_allowlist: ["https://vizzy.example"], devtools: false, downloads: false } },
  supervisor: { console_min_level: "warning", rate_per_output: 50, capture_max: "960x540" },
  telemetry: { buffer_max_mb: 500, buffer_max_days: 7, redaction_profile: "default" },
  signature: "…"                          // controller signing key, over the canonical JSON
}
```

The URL is static per position. Vizzy changes what a screen plays over its own bus, so specs change only when hardware, policy or software changes.

## Bridge spec

```ts
BridgeSpec = {
  schema: 1, site: "observatory-site", generation: 17, issued_at, signature,
  nodes: [{ node, mac, ip, segment }],                       // for transport admission and Wake-on-LAN
  panels: [{ panel, protocol: "mdc"|"pjlink"|"nec"|"lg", host, port, mdc_id?, secret_ref?,
             desired: { power: "on"|"off"|"schedule", input } }],
  schedule: { horizon_days: 14, transitions: [{ at, room, action: "room_on"|"room_off" }] },
  holds: [{ wall, until, by, reason }],
  sequences: { room_on: [...steps], room_off: [...steps] },
  manual_change_grace: { room: "PT4H" | "until_next_transition" },
  update_mirror: { images: ["2026.12.1"] }
}
```

Secrets (PJLink passwords) are not in Git. `secret_ref` names a secret the controller holds and sends encrypted to the bridge only.

## Delivery, acknowledgement, drift

1. The controller derives a spec when either layer changes. If the result differs, the generation rises and the spec is signed.
2. It is pushed over the device's session. The device MUST validate signature and schema before applying.
3. The device acknowledges `observed_generation` and, per field, `applied` or `failed` with a reason.
4. The device reports observed state continuously: connectors present and modes, each output's URL and load state, profile present, image version, policy hash (node); panel power, input, temperature, errors (bridge).
5. The controller compares observed state with the spec and records **drift**: field, desired, observed, first seen, last seen.
6. A spec that fails to apply is not cached as last-known-good. The device keeps the previous one and reports.

## Cold start without a controller

| Situation | Behaviour |
|---|---|
| Valid cached spec | Start every output at once. Report *stale* when the controller returns |
| Cached spec older than the stale threshold | Still use it. Report age as drift on return |
| No cached spec | Show *Not enrolled* with serial, MAC, fingerprint. No content |
| Cached spec fails signature check | Treat as none. Report on reconnect |

## Who reconciles

- The node reconciles itself, continuously, against its cached spec.
- The bridge reconciles panels against its spec, and runs the schedule itself.
- The controller reconciles only what no device can do alone: room power sequences, through the bridge.
- **Manual panel changes:** a changed input is reported as drift and left alone for the room's grace period (Q7). After it, the bridge restores the desired input.

## Operations

One-shot acts that are not desired state. Each has an ID, an idempotency key, a signed envelope, a deadline and a result with checks.

| Kind | Target | Executed by | Checks |
|---|---|---|---|
| `wake` | node | bridge | `node_reachable`, `node_connected` |
| `reboot` | node | supervisor | `node_connected`, `outputs_loaded` |
| `restart_output` | output | supervisor | `output_loaded` |
| `reload_output` | output | supervisor | `output_loaded` |
| `identify` | output, wall | supervisor (overlay), bridge (panel where supported) | none |
| `panel_power` | panel | bridge | `panel_power_matches` |
| `panel_input` | panel | bridge | `panel_input_matches` |
| `room_power` | room | controller → bridge sequence | per step |
| `capture` | outputs | supervisor | `uploaded` |
| `diagnostics_bundle` | output, time window | controller | `bundle_ready` |

Holds are runtime overrides, not operations. Room power changes the room's runtime state, then runs a sequence.

**Room on:** wake nodes → wait until supervisors report → panels on → set inputs. **Room off:** blank outputs → panels off → nodes off. Steps are staggered to limit inrush current.

There is no `shutdown` for a single node and no `execute`.

## Upgrades

- Image versions are desired state with an update window, rolled out by ring: one node, one column, one room, all. Automatic rollback if a node does not acknowledge its spec within a set time after booting the new image.
- A spec schema version is sent only to devices that declare support for it. Roll out supervisors and bridges first, then the features that need the new schema.
- Controller upgrades do not affect playing walls.
