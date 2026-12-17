# OVE-HWM

Hardware management for the Data Observatory's video walls: nodes, panels, projectors and the rooms they sit in.
It replaces the hardware side of [next-ove](https://github.com/dsi-icl/next-ove). The design is in [docs/spec](docs/spec/README.md).

This repository holds the software foundation. Everything runs and is tested without hardware, against simulated panels, nodes and legacy clients.

## Layout

| Path | What it is |
| --- | --- |
| `packages/facility-api` | The Facility API contract (Zod), with a JSON Schema export |
| `packages/spec-schema` | Desired-state files, signed node and bridge specs, the device protocol, signing, redaction, the shared device client |
| `packages/store` | One store interface over MongoDB and memory |
| `packages/drivers` | Panel drivers (Samsung MDC, PJLink, Wake-on-LAN) and their simulators |
| `apps/controller` | Loads desired state from Git, derives and signs specs, runs operations, access, auth, alerts, the API and device sessions |
| `apps/ingest` | Receives signed telemetry batches and stamps them with wall positions |
| `apps/supervisor` | Runs on each node: applies its spec, drives the browsers, sends telemetry |
| `apps/bridge` | Runs on site: panels, the room schedule, node admission, a mux for node sessions |
| `apps/legacy-adapter` | Hosted by the bridge, manages `management: legacy` nodes through the old client's routes |
| `apps/console` | The web console (TanStack Start) |
| `tooling/sim` | A whole simulated site in one process, used by the end-to-end tests |
| `tooling/import-legacy` | Converts next-ove configuration into desired-state files |
| `tooling/legacy-client-sim` | A stand-in for the old node client |

## Running it

Requires Bun 1.4 or later. MongoDB 8 is optional for development.

```bash
bun install
```

Start a simulated site (controller, ingest, a bridge, nodes, panels) with an in-memory store:

```bash
bun tooling/sim/src/main.ts
```

It prints the controller's address and the admin email. In this mode the sign-in code is returned by `/auth/email/start`. To use the console against it:

```bash
HWM_API=http://127.0.0.1:<port> bun --cwd apps/console run dev
```

The controller on its own, in dev mode, loads the spec's example desired state. That example contains placeholder fingerprints, so it is refused until you replace them.

```bash
HWM_DEV=1 bun apps/controller/src/main.ts
```

Main settings: `HWM_STORE` (`mongodb://…` or `memory:`), `HWM_SIGNING_KEY` (Ed25519 PEM), `HWM_DESIRED_GIT` with `HWM_DESIRED_REF` (signed commits required unless `HWM_REQUIRE_SIGNED=0`), `HWM_DESIRED_STATE` (a directory instead of Git), `HWM_SECRETS` (JSON of `secret_ref` values), `HWM_CLIENT_CERT_HEADER`, `HWM_PUBLIC_URL`, `HWM_CONSOLE_URL`, `HWM_BOOTSTRAP_ADMIN`.

## Checks

```bash
bun test packages apps/controller apps/ingest apps/supervisor apps/bridge apps/legacy-adapter tooling
```

```bash
bun --cwd apps/console test
```

```bash
bun run typecheck
```

```bash
bun run lint
```

The store tests also run against MongoDB when `HWM_TEST_MONGO` holds a connection string.

## Deviations from the spec

- **Sign-in.** People sign in with an emailed code, implemented here rather than with better-auth. There is no second factor and no recovery account yet. Email goes to an outbox in the store; there is no SMTP sender.
- **Client certificates.** API clients are identified by a certificate subject that a trusted proxy puts in a header (`HWM_CLIENT_CERT_HEADER`). The controller does not terminate mTLS itself.
- **Bridge mux.** Node sessions pass through the bridge without their own end-to-end TLS. Specs and operations are signed, so the bridge can read node frames but cannot forge them.
- **Bridge pairs.** Both bridges of a pair would drive panels. There is no lease between them yet.
- **Scheduled room off from the bridge alone.** When the controller is unreachable, the bridge's scheduled room off switches panels only.
- **NEC and LG panels.** The drivers answer `unsupported` until the protocol question (Q28) is settled.

## Not verified on hardware

- The Linux node platform (`apps/supervisor/src/platform/linux.ts`): DRM connectors, browser launch, CDP, journal following.
- The MDC and PJLink drivers, beyond their simulators.
- Wake-on-LAN, and reachability through `ping`, on the site network.
