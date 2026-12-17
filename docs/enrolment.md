# Enrolment: letting a machine in

Every machine gets the same supervisor package and the same settings (with GPO on Windows): the controller or bridge address and the controller's public key. Nothing in them names the machine's wall or position. A machine is let in by an administrator in the console, and everything about it is kept in MongoDB.

## The flow

1. **First start.** The supervisor creates its key and uses its host name as its node id (`OBS-PC-07` → `obs-pc-07`; `OVE_NODE_ID` overrides it). Until it is enrolled, every screen shows **Waiting for enrolment** with a short code taken from the key's fingerprint (e.g. `0C9-B0B`), the node id and the screen's name.
2. **It connects and says what it is.** The hello carries its facts: host name, machine serial, MACs, model, operating system, and its screens (name, mode, position, and EDID maker, model and serial where the screen gives them). The controller checks that the machine holds the key (it signs the session nonce), records it in `enrolments` as **pending**, and keeps the session open. One event is logged the first time it asks.
3. **An administrator approves it** under **Machines** in the console, after checking that the code on the machine's screens is the one shown there. Approval:
   - keeps the machine in `machines` (MongoDB), audited as `node.enrol`;
   - adds it to the topology at once (a new generation);
   - turns the waiting session into the node's session, so the machine starts without reconnecting.

   Its screens are not on a wall yet: **Set up screen positions** on the wall places them ([wall-setup.md](wall-setup.md)).
4. **Or refuses it.** A refused key is turned away whenever it connects, until someone forgets it.

## Recognising a known machine

The console flags a waiting machine with the same node id, serial or MAC as a known node. This is what a re-imaged or replaced machine looks like: same name and hardware, new key. Approving it as a replacement gives that node the new key and keeps its screens and positions. The old key stops working. Without `replace: true` the API refuses, so a new key can't take over a node by accident.

Machine serials and MACs are reliable hints. Monitor serials from EDID are often missing or repeated across one batch of panels: they are shown, never relied on.

## Who can do what

Approving, refusing, forgetting and unenrolling need the administrator role on the machine's site (the site of the bridge it came through). A machine that connected directly to the controller has no site; it needs an administrator of every site, who picks the site when approving. Only those administrators see the waiting machines.

## Storage

| Collection | What |
|---|---|
| `enrolments` | Machines waiting or refused, by key fingerprint: the node id they ask for, their facts, their site and bridge, when they were first and last seen. |
| `machines` | Machines enrolled in the console, by node id: key fingerprint, site, serial, MAC, model, image ring, screens, facts, who enrolled them and when. |

At most 500 machines wait at once; more are turned away with a warning event, so a flood of new keys can't fill the store.

## API

| Route | What |
|---|---|
| `GET /enrolments` | Machines waiting or refused, with their code, facts, matches and whether they are connected now. |
| `POST /enrolments/{fingerprint}/approve` | Enrol it (`{site?, model?, image_ring?, replace?}`). The model defaults to the first with enough outputs, the ring to the first ring. |
| `POST /enrolments/{fingerprint}/refuse` | Turn it away from now on. |
| `DELETE /enrolments/{fingerprint}` | Forget it; it can ask again. |
| `GET /machines` | Machines enrolled in the console. |
| `DELETE /machines/{id}` | Unenrol: its key no longer opens a session, and it waits again if it reconnects. |

## Not done yet

- Importing the existing hardware manifest as known machines, so the 32 observatory machines link themselves when they first connect. This will be designed once the manifest is in hand.
- Bridges are still enrolled with the site's configuration, not through the console.
- The Windows supervisor's `facts()` (host name, BIOS serial, model, MACs, and `TOP`/`BOTTOM` monitors with EDID from the registry or WMI) has not been run on Windows. See [windows-node.md](windows-node.md).
- The node model and image ring can't be chosen in the console yet; approval uses the defaults.

## Trying it

`SIM_UNENROLLED=1` makes the sim's last node start unenrolled (the `sim-enrolment` launch configuration runs three Chrome nodes with one waiting). Sign in, open **Machines**, check the code and approve it. Then place its screens with **Set up screen positions** on the sim wall.
