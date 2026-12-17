# 14 · Open questions and assumptions

Numbers match the review ([reference/ove-hardware-review.md](reference/ove-hardware-review.md) §12) so answers can be traced. **Blocks** says which phase cannot finish without the answer. The implementer SHOULD send this list to the product owner and IT before Phase 1 starts.

## Questions

| # | Question | Ask | Blocks | Default if unanswered |
|---|---|---|---|---|
| Q1 | Who maintains the deployed fork, and how does it differ from `dev` at `d6065366`? Can we read it? | PO | 0 | Treat the deployed fork as `dev` and verify each Phase 0 fix on site |
| Q2 | Who owns OVE-HWM after delivery: the DSI's OVE team, IT or a contractor? | PO | 2 | None. Must be answered |
| Q3 | Does the Observatory run `ove-core` today? | PO | 8 | Assume yes; switch off only its hardware path |
| Q4 | Is the Laboratory, or one wall column, available for a pilot of several weeks? | PO | 8 | One column of the Observatory out of hours |
| Q5 | Power policy: schedule, calendar-driven, or manual? Which calendar is the source of bookings? | PO | 3 | Authored weekly schedule plus holds; no calendar |
| Q6 | How many sites, rooms, walls and nodes, now and in three years? | PO | 1 | Tens of nodes (X8) |
| Q7 | May presenters switch panel inputs by hand? How long should the facility leave a manual change alone? | PO | 3 | 4 hours or until the next scheduled transition |
| Q8 | Who may read page console logs, and for how long? | PO, data protection | 4 | Engineers only; 90 days for warnings and errors |
| Q9 | Which OS and hardware do the nodes run? Do they have TPMs? | IT | 1 | Linux, x86-64, TPM 2.0 where present |
| Q10 | Will IT run a private CA for nodes, bridges, the controller and Vizzy? | IT | 1 | A small CA run by OVE under IT's policy |
| Q11 | Is there a facility VLAN? Under what policy may operators see camera images? | IT | 1 | VLAN required; no cameras in v1 |
| Q12 | Are panels networked one by one, with network standby on? Any daisy-chained MDC links? Projectors with PJLink passwords? | IT, AV | 3 | Each panel networked; support MDC IDs on a chain |
| Q13 | Which imaging and update tools does IT use, and can they hold a read-only signed image with staged roll-out? | IT | 2 | Debian image with `systemd-sysupdate` |
| Q14 | Is anyone monitoring nodes today? Where should alerts go? | IT | 3 | Email to Administrators and the room's Operators |
| Q15 | Where do the controller and ingest service run? | IT | 3 | College hosting |
| Q16 | Are directed broadcasts routed to node subnets, or must Wake-on-LAN be sent from each room? | IT | 3 | Send from each segment: bridge foot or relay |
| Q17 | Does each site need a bridge pair? | PO, IT | 3 | A pair for the Observatory; single elsewhere |
| Q18 | Which time source should the facility use? What retention and redaction rules apply? | IT | 4 | College NTP; rules in 09-telemetry.md |
| Q19 | Is signing in to both OVE-HWM and Vizzy acceptable until college sign-on? | PO, IT | 3 | Yes, two accounts |
| Q20 | Which non-Vizzy content runs on the walls, and who operates it? | PO | 3 | Outputs may point at any allowlisted URL; labelled by origin |
| Q21 | Will IT use the HWM console as its main tool? Who administers OVE-HWM accounts until college sign-on? | IT | 6 | Yes; two named IT Administrators |
| Q22 | Does any tool or person still use `ove-core`'s hardware routes or `ove-core-ui`'s other pages? | PO, OVE | 8 | Search access logs before switch-off |
| Q23 | Can OVE-HWM run its own MongoDB, and where? | IT | 3 | Same hosting as the controller |
| Q24 | Which walls run without OVE-HWM, and is *Expected, not captured* acceptable there? | PO | Vizzy | Laboratory and staging walls |
| Q25 | May OVE-HWM send alert email through the college mail relay? | IT | 3 | Yes |
| Q26 | Where will the controller run relative to the walls? | IT | 3 | College network; bridge path unchanged either way |
| Q27 | Will IT let OVE-HWM read or power-cycle switch ports? | IT | none | No switch control |
| Q28 | Which panel makes and models are installed, room by room, and which protocol does each speak? | AV | 3 | Samsung MDC and PJLink only; others are a change request |
| Q29 | Which contractors need access, for which rooms, for how long? | PO, AV | 6 | None until asked |

## Assumptions to verify

| # | Assumption | Verify in |
|---|---|---|
| X8 | Few sites; tens of nodes, not thousands | Q6 |
| X10 | Chromium's DevTools Protocol reports console messages and exceptions from cross-origin and sandboxed frames when auto-attached | Phase 1 spike |
| X12 | Bun can run the supervisor and bridge (DevTools pipe, UDP broadcast, mTLS, long uptime); better-auth offers the OAuth provider and second factor the design needs | Phase 1 spike |
| X13 | MongoDB time-series collections take a few thousand records per second on modest hardware | Phase 4 load test |
| X5, X6 | Panels are networked individually with network standby on; MDC power-on over the network needs network standby | Q12, bench |
| X9 | Wake-on-LAN needs a sender on the node's layer-2 segment unless directed broadcasts are routed | Q16 |
