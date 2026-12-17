# 11 · HWM console

OVE-HWM's own UI. It is **plain, not minimal**: it can do every facility task, without content context, walls drawn to scale or previews. Vizzy Operations adds those. A mock-up is in [mockups/hwm-console.html](mockups/hwm-console.html) (open it in a browser; fake data).

## Rules

- A TanStack Start app that calls facility API v1 like any other client. It has no private back door. If the console needs data, the API serves it.
- Uses Vizzy's design tokens (`mockups/tokens.css`, from the Vizzy design system), published as a package. It does not import Vizzy's components.
- Every page has loading, error, empty and stale states. Stale data shows its age.
- WCAG 2.2 AA: keyboard, labels, live regions for status changes, no colour-only meaning.
- Every action is confirmed in proportion to its effect, using the operation `preview`: the dialog lists every output and panel affected. Room power names the room and what goes dark. No "Are you sure".
- Every action asks for a reason when it affects more than one output.
- Buttons follow `GET /me/allowed-actions`. An action the person may not take is absent, not disabled, except where its absence would confuse (then disabled with the reason).

## Pages

| Page | Content | Roles |
|---|---|---|
| Sites and rooms | Each site with its bridges and link state; each room and wall with outputs loaded, attention items, legacy count | Viewer |
| Wall | Grid of positions by state; selected position: output, browser, crashes, node, panel, temperatures, annotations, age; actions; recent events; drift table | Viewer; actions by role |
| Schedule and holds | Next transitions per room; holds with author, reason, expiry; create and end holds | Viewer; holds need Room power |
| Events | Filters as the API; results table; live tail | Viewer; console lines need Engineer |
| Alerts | Open and closed; acknowledge | Viewer; acknowledge needs Operator |
| Operations | Recent operations with steps and checks | Viewer |
| People and grants | People, grants with expiry and last use, term review, invite | Administrator |
| Connections | Apps acting for people; revoke | Own: everyone. All: Administrator |
| Clients | Machine identities and scopes | Administrator |
| Audit | Filterable audit log, export | Engineer, Administrator |

## Not in the console

Content, previews, Vizzy launches, desired-state editing (Git), enrolment approval (Git), image builds.

## Acceptance

With Vizzy stopped, an IT engineer can: power a room off and on; find why a screen is blank from its events; restart one screen's browser; place and end a hold; acknowledge an alert; remove a person's grant and see the effect at once.
