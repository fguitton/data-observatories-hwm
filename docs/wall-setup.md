# Wall setup: which screen is where

Discovery tells the controller which machines and screens exist, not where they hang. On the observatory's Windows machines the two stacked screens may come back in either order, and nothing in the hardware says which column a machine feeds. Wall setup lets an administrator place them by eye, and keeps the result in MongoDB.

## How it works

1. An administrator opens a wall in the console and chooses **Set up screen positions**, starting from the current positions or from nothing placed.
2. Every screen of every machine taking part stops showing content and shows a pattern instead (`apps/controller/src/setup-pattern.ts`): a large code (`A1`, `B1`, …) and a colour per machine, its connector, and its piece of one picture drawn across the whole wall at the current guess. The picture has screen-grid lines, both wall diagonals, a centre circle and each screen's `c:r`. A machine not placed yet shows stripes.
3. The console shows the grid and the machine cards. The administrator drags machines (or clicks one, then a position) until the picture on the physical wall is whole: lines meet, the circle is round and the diagonals run corner to corner. A machine keeps its shape when moved; dropping it on another of the same shape swaps them. **Swap its screens** flips a machine whose screens came up the wrong way round, and **Flash on the wall** makes its screens blink to find it.
4. **Save** writes the positions to MongoDB, audited, and the screens show their content again. **Cancel** keeps the positions saved before.

Each change goes to the controller with the version the console last saw; if another administrator changed the draft in between, the change is refused (409) and the console shows their version. The screens show the new guess within a second or two, since the derivation runs again and the supervisors load the new pattern page.

## Storage

| Collection | What |
|---|---|
| `wall_setups` | A setup in progress: the draft (`"c:r"` → output), the machines with their codes and colours, the flash, the version, who started it. |
| `wall_mappings` | The saved positions of a wall, who saved them and when. |

A saved mapping replaces the wall's positions from the desired state when the topology is built (`effectiveState` in `apps/controller/src/wall-setup.ts`), and saving builds the topology again (a new generation). Outputs that no longer exist, that another wall's mapping claims, or that fall outside the grid are dropped from the mapping.

## API

| Route | What |
|---|---|
| `GET /walls/{id}/mapping` | The positions in use and where they come from (`setup` or `default`). |
| `GET /walls/{id}/setup` | The setup in progress, or 404. |
| `POST /walls/{id}/setup` | Start (`{from: "current" \| "empty"}`). |
| `PUT /walls/{id}/setup` | Change the draft (`{draft, version}`). |
| `POST /walls/{id}/setup/flash` | Make a machine's screens blink (`{node}`). |
| `POST /walls/{id}/setup/save` | Save (`{version}`). |
| `DELETE /walls/{id}/setup` | Cancel. |

Starting, changing, saving and cancelling need the administrator role over the wall. The machines that take part are the nodes at the wall's site whose outputs are on this wall or on none, and that are not in another wall's setup.

## Pattern page and policy

The pattern is a `data:text/html` page, so it needs no server. Outputs in setup get the browser policy `ove-hwm-setup`, which allows only `data:text/html` (Linux writes it as `data:*` in `URLAllowlist`). A Windows platform that writes Chrome policies needs the same.

## Trying it

The Chrome sim hangs machines in a different column from the one the configuration gives them (`SIM_SHUFFLE`, on by default; `SIM_SHUFFLE=0` turns it off), so the picture starts broken. Start a setup on the sim wall, swap the two machines, and save.
