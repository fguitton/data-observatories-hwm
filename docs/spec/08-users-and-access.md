# 08 · Users and access

OVE-HWM has its own people, roles and audit. It never depends on Vizzy to decide who may act.

## Who uses it

| Group | Typical role | Scope |
|---|---|---|
| Observatory operators | Operator; Room power for their rooms | Their site or rooms |
| IT facility staff | Engineer; a few Administrators | All sites |
| Estates and the AV contractor | Operator or Room power, with an expiry | The rooms in a work order |
| OVE engineers | Engineer | All sites |
| Researchers, presenters | None. Their content actions in Vizzy never reach OVE-HWM | n/a |

## Roles

Five fixed roles. No custom roles in v1; scope does the fine-tuning.

| Role | Includes | Can |
|---|---|---|
| Viewer | — | Read topology, state, schedule, series, events without page console, alerts |
| Operator | Viewer | `identify`, `reload_output`, `restart_output`, `wake`, `reboot`, `panel_input`, `capture`; acknowledge alerts |
| Room power | Viewer | `panel_power`, `room_power`, holds |
| Engineer | Viewer | Page console and exception events; `diagnostics_bundle`; the audit log |
| Administrator | All of the above | People, grants, clients, connections, the term review |

Operator and Room power are separate on purpose: room power interrupts a whole room.

## Entities

| Entity | Fields | Rules |
|---|---|---|
| Person | ID, name, email, status, sign-in source, expiry, last seen | Only what sign-in and audit need |
| Grant | Subject (person, later group), role, scope (all, site, room, wall), granted by, reason, created, expiry, last used | The only way to give authority. Authority is the union of grants whose scope covers the target |
| Client | Certificate subject, kind, scopes, owner, active | Machines only |
| Connection | Person, client, granted, last used, refresh expiry | Created by the connect flow. Revocable by the person and by Administrators |
| Audit record | Time, actor, via (console, API, delegated), via client, action, targets, reason, outcome, operation | Every allowed and denied action. Kept 2 years, as Vizzy's activity log |

Schemas: [contract/src/people.ts](contract/src/people.ts).

## Rules

- A grant with no expiry needs an Administrator. Contractor grants MUST expire; the granter is warned 7 days before.
- *Opinion:* Room power and Administrator require a second factor at sign-in.
- **Term review:** each term, the console lists every grant with its last use. An Administrator confirms or removes each. This is the leaver control until college sign-on.
- **Two local recovery accounts** for when college sign-on is down. Credentials sealed and held by IT. Each use alerts every Administrator.
- Desired state and enrolment are not roles. They are reviewed Git commits.
- An action whose target spans scopes (for example `room_power` on a room) needs a grant covering the whole target.

## Sign-in

| Stage | How |
|---|---|
| Now | better-auth with email codes, as Vizzy. Second factor for the two strong roles. *Assumption (X12):* better-auth plugins cover both |
| With college sign-on | OVE-HWM trusts the college identity provider. Directory groups receive grants. Local accounts remain only for recovery |

## Vizzy's access

| Call | Identity | Authority |
|---|---|---|
| Reads | Vizzy's client certificate | Scope `facility:read` |
| Page console content | Vizzy's client certificate | Scope `console:read`. Vizzy shows it only to people who may see that project |
| Actions | Vizzy's certificate **plus** the person's access token | The person's grants. Scope `operations:delegated` only lets Vizzy present tokens |

### Connect flow

1. In Vizzy Operations, a person chooses *Connect facility account*.
2. Vizzy redirects to `GET /oauth/authorize` (authorisation code with PKCE), naming its client.
3. The person signs in to OVE-HWM and approves the connection once.
4. Vizzy's server exchanges the code at `POST /oauth/token`. It stores the access token (15 min) and refresh token (30 days), encrypted, against that Vizzy user.
5. Vizzy calls `GET /me/allowed-actions` and shows only those buttons.
6. Every action carries the person's access token. OVE-HWM audits the real person, with `via: delegated` and the client.
7. Revoking the connection or the person in OVE-HWM takes effect at the next call.

OVE-HWM never matches people across systems by email. It records the Vizzy display name only as a label, if Vizzy sends one.

Until college sign-on, facility staff who use Operations have two accounts. Staff who only need the facility use the HWM console and need no Vizzy account.
