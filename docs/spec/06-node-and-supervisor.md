# 06 · Node and supervisor

## What a node holds

1. A signed, read-only image, byte-identical on every node.
2. Its identity: private key, certificate, the CA certificate, the bridge's address.
3. Its last-known-good spec, signed, with its generation.
4. Buffers: unsent telemetry, and one browser profile per output.

There is no per-node configuration file. A wiped node needs only re-enrolment.

## Image

| Requirement | Detail |
|---|---|
| Base | *Opinion:* Debian, read-only root, A/B partitions, `systemd-sysupdate`. IT's tool if it differs (Q13) |
| Browser | Chromium from the distribution, so security fixes arrive with OS updates |
| Compositor | Wayland kiosk compositor, one full-screen Chromium per output. Weston kiosk shell or a locked Sway, chosen by the Phase 1 spike |
| Outputs | Pinned by connector name (`DP-1`), never by enumeration order |
| Profiles | One persistent profile per output on a writable partition. Never wiped by any operation. Vizzy's screen identity lives here (its key is in `localStorage`) |
| Units | One systemd unit per output browser, `Restart=always` with back-off. A crash restarts one screen |
| Policies | Chromium managed policies from the spec: URL allowlist, DevTools off for users, no extensions, downloads off, no password manager, no first-run prompts |
| Time | `chrony` to the site's time source (through the bridge if needed) |
| No | Electron, Node, preload scripts, listening ports, SSH by default |

## Supervisor

One signed binary (`bun build --compile`), unprivileged user, systemd sandboxing, no listening port.

| Duty | How |
|---|---|
| Session | One WebSocket over mutual TLS to the controller, through the bridge. Reconnect with back-off and jitter |
| Apply the spec | Validate signature and schema. Write unit drop-ins and the policy file. Restart only affected outputs. Acknowledge per field. Cache as last-known-good only after success |
| Observed state | Every 10 s and on change: connectors and modes, each output's URL, load state, crash count, profile present, image version, policy hash, CPU, memory, temperatures (`/sys/class/hwmon`), disk, clock offset |
| Browser diagnostics | One DevTools Protocol client per output over `--remote-debugging-pipe`, with auto-attach to frames. Collect `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, `Log.entryAdded`, `Page` lifecycle, `Network.loadingFailed` (main frame always, subresources sampled), `Inspector.targetCrashed` |
| Context marker | Recognise console lines starting `[vizzy-context] ` followed by JSON. Keep the latest per output as `annotations["vizzy-context"]` and stamp later records with it. Never interpret the fields |
| Journald | Follow `journalctl -o json --follow` for kernel, GPU, OOM, coredump and unit events |
| Telemetry | Redact, rate-limit, buffer in `bun:sqlite` with a hard cap, ship in batches ([09-telemetry.md](09-telemetry.md)) |
| Operations | `reboot` through logind with one polkit rule; `restart_output`, `reload_output` through the unit or DevTools; `identify(output)` as a full-screen overlay; `capture(outputs, max)` by compositor screen copy, scaled on the node, uploaded with a short-lived link from the controller |
| Cold start | As [04-desired-state.md](04-desired-state.md#cold-start-without-a-controller) |

Operations arrive signed. The supervisor MUST verify the signature, the target, the deadline and that the idempotency key is new before acting.

## Enrolment

1. A first-boot node creates its key (in the TPM where possible) and shows *Not enrolled* with serial, MAC and certificate fingerprint.
2. A technician adds the node to `nodes/<node>.yaml` with that fingerprint, in a reviewed commit.
3. The controller issues the certificate when the node next connects, and sends its first spec.

Nothing on the screen grants access. There is no PIN.

## If nodes run Windows (Q9)

Edge in Assigned Access, Windows Update, and the same supervisor as a service (Node instead of Bun if needed). The spec and API do not change. This doubles the image work; decide in Phase 1.
