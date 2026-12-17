# OVE-HWM

Hardware management for the Data Observatory's video walls: nodes, panels, projectors and the rooms they sit in.
It replaces the hardware side of [next-ove](https://github.com/dsi-icl/next-ove). The design is in [docs/spec](docs/spec/README.md); live frames, wall setup, enrolment and the configuration store, which the spec does not cover, are in [docs/live-frames.md](docs/live-frames.md), [docs/wall-setup.md](docs/wall-setup.md), [docs/enrolment.md](docs/enrolment.md) and [docs/configuration.md](docs/configuration.md).

This repository holds the software foundation. Everything runs and is tested without hardware, against simulated panels, nodes and legacy clients.

## Layout

| Path | What it is |
| --- | --- |
| `packages/facility-api` | The Facility API contract (Zod), with a JSON Schema export |
| `packages/spec-schema` | Configuration schemas, signed node and bridge specs, the device protocol, signing, redaction, the shared device client |
| `packages/store` | One store interface over MongoDB and memory |
| `packages/drivers` | Panel drivers (Samsung MDC, PJLink, Wake-on-LAN) and their simulators |
| `apps/controller` | Keeps the configuration in MongoDB, derives and signs specs, runs operations, access, auth, alerts, the API and device sessions |
| `apps/ingest` | Receives signed telemetry batches and stamps them with wall positions |
| `apps/supervisor` | Runs on each node: applies its spec, drives the browsers, sends telemetry and live frames |
| `apps/bridge` | Runs on site: panels, the room schedule, node admission, a mux for node sessions |
| `apps/legacy-adapter` | Hosted by the bridge, manages `management: legacy` nodes through the old client's routes |
| `apps/console` | The web console (TanStack Start) |
| `tooling/sim` | A whole simulated site in one process, used by the end-to-end tests |
| `tooling/import-legacy` | Converts next-ove configuration into draft configuration files, to review and import |
| `tooling/legacy-client-sim` | A stand-in for the old node client |

## Running it

Requires Bun 1.4 or later, and Docker or Podman with Compose for the services.

```bash
bun install
```

Start MongoDB and Mailpit from [compose.yaml](compose.yaml):

```bash
bun run services:up
```

| Service | Address | Used by |
| --- | --- | --- |
| MongoDB | `mongodb://127.0.0.1:27017` | `HWM_STORE`, `SIM_STORE`, `HWM_TEST_MONGO` |
| Mailpit SMTP | `smtp://127.0.0.1:1025` | `HWM_SMTP_URL`, `SIM_SMTP_URL`, `HWM_TEST_SMTP` |
| Mailpit inbox | http://localhost:8025 | reading the mail the controller sends |

Start a simulated site (controller, ingest, a bridge, nodes, panels, a projector) on port 8080, using both services:

```bash
bun run sim
```

Then the console, in another terminal:

```bash
HWM_API=http://127.0.0.1:8080 bun --cwd=apps/console run dev
```

Open http://localhost:3000 and sign in as `admin@sim.example`. A wall's page draws its grid with what each screen shows, and the selected screen at full size (live frames; see [docs/live-frames.md](docs/live-frames.md)). The code arrives in Mailpit; in development mode the sign-in page also shows it. The sim empties its database (`ove_hwm_sim`) at every start, so a restart signs everyone out. Without `SIM_STORE` and `SIM_SMTP_URL` it runs in memory with no services at all.

### What the simulated site is

Every device runs in the same process. The panels and projector are protocol simulators on local TCP ports, and the legacy node is a stand-in for the old client. The node supervisors run the real supervisor code on one of two platforms:

- **Virtual** (default, `apps/supervisor/src/platform/sim.ts`): pretends to drive displays and browsers. No windows open; the tests use it.
- **Chrome** (`SIM_CHROME=1`, `apps/supervisor/src/platform/desktop.ts`): one real Chrome window per output, driven over the DevTools pipe by the same code as the Linux node. Windows are tiled by wall position at a fifth of their size (`SIM_CHROME_SCALE`), and show a stand-in wall page served on port 8090 that logs to the console, so telemetry, identify, blank, reload and capture all work. It defaults to 2 nodes × 2 outputs (`SIM_NODES`, `SIM_OUTPUTS`), each machine's screens stacked in one column as in the observatory. Machines hang in a different column from the one the configuration gives them (`SIM_SHUFFLE=0` turns this off), to try wall setup. `SIM_UNENROLLED=1` makes the last node start unenrolled, waiting for approval under Machines. `SIM_CHROME` can also be the path to a Chrome or Chromium executable.

```bash
bun run sim:chrome
```

Closing the sim (Ctrl-C) closes the windows. The Linux platform (`platform/linux.ts`) is the one a real node uses: kiosk Chromium on DRM connectors under a Wayland compositor. It needs a Linux node and has not been run on hardware. The Windows platform (`platform/windows.ts`, [docs/windows-node.md](docs/windows-node.md)) is for the observatory's GPO-managed Windows nodes: one kiosk Chrome or Edge per monitor, with monitors named `TOP`/`BOTTOM` by position, never by Windows display number. It has not been run on Windows.

### The controller on its own

The configuration is kept in MongoDB. A new installation starts with none: import one under Configuration in the console, or set `HWM_CONFIG_SEED` to a YAML or JSON file (or a folder of objects) to import it at the first start. The seed is used only while MongoDB holds no configuration.

```bash
HWM_DEV=1 bun apps/controller/src/main.ts
```

Main settings: `HWM_STORE` (`mongodb://…`, with the database in the path, or `memory:`), `HWM_SIGNING_KEY` (Ed25519 PEM), `HWM_CONFIG_SEED` (the first configuration), `HWM_SECRETS` (JSON of `secret_ref` values), `HWM_SMTP_URL` and `HWM_MAIL_FROM`, `HWM_FRAME_STALE_AFTER_MS`, `HWM_FRAME_WATCH_MAX`, `HWM_CLIENT_CERT_HEADER`, `HWM_PUBLIC_URL`, `HWM_CONSOLE_URL`, `HWM_BOOTSTRAP_ADMIN`.

## Checks

```bash
bun run test:services
```

That runs every test, including the ones that need MongoDB and Mailpit. Without the services, the same tests run with those skipped:

```bash
bun test packages apps/controller apps/ingest apps/supervisor apps/bridge apps/legacy-adapter tooling
```

The Chrome-mode test opens real windows, so it runs only on request:

```bash
bun run test:chrome
```

```bash
bun --cwd=apps/console test
```

```bash
bun run typecheck
```

```bash
bun run lint
```

## Deviations from the spec

- **Configuration in MongoDB.** Sites, rooms, walls, nodes, policies, image rings and models are one versioned document in MongoDB, changed in the console (Configuration) or the API. Each change is validated whole with the spec's checks, audited, and kept in a history from which any version can be restored. See [docs/configuration.md](docs/configuration.md).
- **Live frames.** Nodes send a small picture of each output when it changes, and a full-size one while someone holds a watch lease on it. The controller keeps the latest in memory and serves them (`GET /api/v1/frames`, `POST /api/v1/frames/watches`). The spec has no screen previews; next-ove had them, and only the nodes can take them. See [docs/live-frames.md](docs/live-frames.md).
- **Enrolment.** A machine with a key nobody enrolled shows a code on its screens and waits; an administrator approves it under Machines in the console, and it starts at once. Enrolled machines are kept in MongoDB (`machines`). A re-imaged machine is recognised by name, serial or MAC, and gets its new key only as an explicit replacement. See [docs/enrolment.md](docs/enrolment.md).
- **Wall setup.** An administrator places each machine's screens on a wall by eye: the screens show a code, a colour and their piece of one wall-wide picture, and the console moves machines until the picture is whole. The positions are saved in MongoDB (`wall_mappings`) and replace the wall's positions in the configuration. See [docs/wall-setup.md](docs/wall-setup.md).
- **Sign-in.** People sign in with an emailed code, implemented here rather than with better-auth. There is no second factor and no recovery account yet. Mail goes through SMTP when `HWM_SMTP_URL` is set, and a copy with its delivery result is kept in the store's outbox.
- **Client certificates.** API clients are identified by a certificate subject that a trusted proxy puts in a header (`HWM_CLIENT_CERT_HEADER`). The controller does not terminate mTLS itself.
- **Bridge mux.** Node sessions pass through the bridge without their own end-to-end TLS. Specs and operations are signed, so the bridge can read node frames but cannot forge them.
- **Bridge pairs.** Both bridges of a pair would drive panels. There is no lease between them yet.
- **Scheduled room off from the bridge alone.** When the controller is unreachable, the bridge's scheduled room off switches panels only.
- **NEC and LG panels.** The drivers answer `unsupported` until the protocol question (Q28) is settled.

## Not verified on hardware

- The Linux node platform (`apps/supervisor/src/platform/linux.ts`): DRM connectors, browser launch, CDP, journal following, and frame capture with `grim`.
- The Windows node platform (`apps/supervisor/src/platform/windows.ts`): monitor enumeration, kiosk browsers per monitor, registry policy, GDI screen copies and `shutdown.exe`. See [docs/windows-node.md](docs/windows-node.md) for the design and what to check on a Windows machine.
- The MDC and PJLink drivers, beyond their simulators.
- Windows nodes. The observatory's nodes run Windows today and the supervisor has no Windows platform yet (see [docs/live-frames.md](docs/live-frames.md#windows)).
- Wake-on-LAN, and reachability through `ping`, on the site network.
