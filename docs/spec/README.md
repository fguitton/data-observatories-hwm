# OVE-HWM specification pack

The specification for rebuilding the Observatory's hardware manager (OVE-HWM) to replace the hardware parts of `dsi-icl/next-ove`, and for the facility API that Vizzy V2 consumes.

**Status:** draft 1, 17 December 2026. Derived from a read-only review of `next-ove` `dev` at `d6065366` and of Vizzy V2 (`data-observatories-driver` `81222928`). Nothing in it was built or run.

## Read in this order

| File | What it settles |
|---|---|
| [01-brief.md](01-brief.md) | Scope, goals, non-goals, fixed decisions, glossary |
| [02-architecture.md](02-architecture.md) | Components, boundaries with Vizzy, trust, data flows, failure behaviour |
| [03-technology.md](03-technology.md) | Stack (Vizzy V2's), and why Nx and Electron go; spikes; repository layout |
| [04-desired-state.md](04-desired-state.md) | The declarative model: layers, specs, acknowledgement, drift, operations, upgrades |
| [05-facility-api.md](05-facility-api.md) | Facility API v1, the one public interface |
| [contract/](contract/) | `@ove/facility-api`: the authoritative Zod 4 schemas and route table (reference draft, not compiled) |
| [06-node-and-supervisor.md](06-node-and-supervisor.md) | Node image, kiosk, supervisor, enrolment |
| [07-site-bridge.md](07-site-bridge.md) | The site bridge: transport, LAN drivers, local survival |
| [08-users-and-access.md](08-users-and-access.md) | People, roles, grants, clients, the connect flow with Vizzy |
| [09-telemetry.md](09-telemetry.md) | Sources, path, redaction, retention, correlation with Vizzy |
| [10-transition.md](10-transition.md) | **The removable legacy layer**, the importer and the migration runbook |
| [11-console.md](11-console.md) | OVE-HWM's own console. Mock-up: [mockups/hwm-console.html](mockups/hwm-console.html) |
| [12-vizzy-integration.md](12-vizzy-integration.md) | What Vizzy Operations needs, field by field; six gaps to settle |
| [13-delivery-plan.md](13-delivery-plan.md) | Phases, sizes, acceptance, tests, definition of done, risks |
| [14-open-questions.md](14-open-questions.md) | Questions with defaults, and assumptions to verify |
| [examples/desired-state/](examples/desired-state/) | Illustrative desired-state files |

## Reference

| Path | Content |
|---|---|
| [reference/ove-hardware-review.md](reference/ove-hardware-review.md) | The full review with `file:line` evidence. Its sections were written in several passes; where it and this pack differ, **this pack wins** |
| [reference/wall-preview-capture.md](reference/wall-preview-capture.md) | How Vizzy renders previews, and Vizzy's view of the facility layer (§7) |
| [reference/product-decisions.md](reference/product-decisions.md) | Product decisions; 17–20 concern OVE-HWM |
| [reference/technical-implications.md](reference/technical-implications.md), [reference/implementation-priorities.md](reference/implementation-priorities.md) | Vizzy's side of the work |
| [reference/feature-inventory.md](reference/feature-inventory.md) | Vizzy's feature inventory; its facility rows point to OVE-HWM |
| [reference/operations-prototype/](reference/operations-prototype/) | Vizzy's interactive prototype. Open `index.html`; Operations screens A01–A09 |

Some links inside the reference documents point to folders not in this pack (design system, other prototypes). They are not needed to build OVE-HWM.

## Citations

`ove:path:line` is `dsi-icl/next-ove` at `d6065366`. `driver:path:line` is Vizzy V2 at `81222928`. `Q` numbers are open questions, `X` numbers assumptions, both in [14-open-questions.md](14-open-questions.md). Review finding IDs (A2, K1, R1…) are in the review §3.

## What to send back

1. Answers or owners for the questions marked as blocking Phase 1.
2. The Phase 1 spike report and the frozen contract v1.0.
3. Any disagreement with a MUST or an *Opinion*, with evidence.
