# 09 · Telemetry

## Sources

| Source | Collected by | Content |
|---|---|---|
| Page console and exceptions, per output and frame | Supervisor, DevTools | Level, message, source URL and line, stack, frame origin |
| Page lifecycle and load failures | Supervisor, DevTools | Navigations, load times, HTTP, network and certificate errors |
| Renderer crash or hang | Supervisor, DevTools and unit restarts | Reason, restart count |
| Browser and compositor processes | Supervisor, journald and coredump metadata | Unit failures, exit codes |
| Kernel: GPU resets, OOM kills, display hot-plug | Supervisor, journald and udev | Driver resets, killed process, connector changes |
| Host metrics | Supervisor, `/proc`, `/sys/class/hwmon`, `chrony` | CPU, memory, temperatures, disk, clock offset |
| Panels and projectors | Bridge drivers | Power, input, temperature, errors |
| Bridge | Its own records | Transport, drivers, schedule, buffers |
| Controller | Audit and operations | Overrides, operations, generations, drift, alerts |

## Path

1. **On the node:** the supervisor collects, redacts, rate-limits and buffers in `bun:sqlite`. Cap from the spec (default 500 MB or 7 days). Dropped records are counted and reported.
2. **Through the bridge:** batches travel at lower priority than control. When the wide-area link is down the bridge buffers too, with its own cap.
3. **Ingest service:** a separate process from the controller. Validates the producer's certificate against the record's `node`, `bridge` or `site`, adds topology (`wall`, `c`, `r` from the spec generation in force), writes to MongoDB time-series collections.
4. **Store:** OVE-HWM's own MongoDB. Load-test in Phase 4 (X13).

## Record

Every record carries: time, producer (certificate subject), boot ID, per-process sequence number, node, output, connector, spec generation, `{wall, c, r}` from that generation, annotations, level, source, message.

## Redaction (on the node, before anything leaves)

- Strip query strings from URLs except allowlisted keys (`w`, `c`, `r`).
- Drop cookies, `Authorization` headers and anything matching token patterns.
- Cap messages at 8 KB and 50 records per second per output, with a drop counter.

## Retention

*Opinion,* to agree with IT and data protection (Q8, Q18):

| Level or kind | Kept |
|---|---|
| debug, info | 14 days |
| warning, error | 90 days |
| crashes, operations, audit, alerts | 2 years (audit matches Vizzy's activity log) |
| metrics | 1-minute for 14 days; 1-hour roll-ups for 1 year |

## Access

- Page console and exception content is project data. Only Engineers and clients with `console:read` see it. Vizzy shows it only to people who may see the project.
- Everything else follows the reader's grants and scopes.

## Correlation with Vizzy

- **Position:** every browser record is stamped with node, connector, spec generation and the `{wall, c, r}` of that generation, so a query by position stays right after hardware moves.
- **Launch:** Vizzy's wall page writes `[vizzy-context] {"launchId":…,"projectId":…,"commitId":…,"slideId":…,"deviceId":…}` to its console when its context changes. The supervisor keeps the latest per output and stamps later records with it as `annotations["vizzy-context"]`. The marker format is a versioned contract owned by Vizzy; OVE-HWM treats it as opaque key-value pairs.
- **Device:** a change of `deviceId` on an output is reported as drift. That flags a Vizzy device on the wrong node without replacing Vizzy's enrolment.

## Clocks

Every node, bridge, controller, ingest service and Vizzy server syncs to the same college time source. Alarm above 50 ms offset. Records from a host over the threshold carry `clock_flagged: true`.
