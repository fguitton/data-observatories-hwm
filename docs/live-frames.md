# Live frames

OVE-HWM is the only software that runs on the render nodes, so it is the only party that can see what each screen shows. Live frames give the console, and Vizzy, a recent picture of every output without the controller being sent a stream of identical images.

This adds to the spec, which had no screen previews. The old hardware manager (next-ove) showed one: its Electron client captured the screens and the bridge polled for the captures.

## How it works

1. **The node captures.** Every 2 s (`intervalMs`) the supervisor captures each enabled output as a JPEG of at most 480 × 270 (`maxW`, `maxH`; never more than 960 × 540). It also makes a 32 × 18 greyscale thumbnail.
2. **The node compares.** It compares the thumbnail with the one from the last frame it sent for that output. It sends a new frame only when the picture changed enough:
   - the mean difference over the thumbnail is at least 0.4 % (`meanThreshold` 0.004), or
   - any one cell changed by at least 12 % (`cellThreshold` 0.12). This catches a small area that changed a lot, such as a dialog or an error message.
3. **Otherwise it confirms.** At most every 30 s (`confirmEveryMs`) it sends a small `frame_unchanged` message, so the controller knows the frame it holds is still current.
4. **The controller keeps the latest frame in memory.** It holds one frame per output. Frames are never written to the store or to disk, and a restart starts with none. Each new frame gets a new version number.
5. **Clients fetch frames when they need them.** The console, or Vizzy, lists frames and downloads an image only when its version changed.

A node sends frames only while its session is up. When it reconnects, it sends every output again in full, so the controller is never left with an old frame after a restart.

## Device protocol

Both messages are in [`packages/spec-schema/src/protocol.ts`](../packages/spec-schema/src/protocol.ts).

| Message | Fields |
| --- | --- |
| `frame` | `output`, `taken_at`, `mime` (`image/jpeg`, `image/webp`, `image/png`), `width`, `height`, `data` (base64, at most 700 000 characters), `change` (0–1, how much the picture changed) |
| `frame_unchanged` | `output`, `checked_at` |

The controller accepts a frame only for an output that belongs to the sending node in the current topology. A node cannot send frames faster than one every 250 ms per output.

## Facility API

| Route | Returns |
| --- | --- |
| `GET /api/v1/frames?wall=&node=&output=` | The metadata of every frame the caller may read, in wall order: `output`, `node`, `wall`, `c`, `r`, `taken_at`, `checked_at`, `width`, `height`, `mime`, `version`, `change`, `stale` |
| `GET /api/v1/frames/{output}/image` | The image, with `ETag: "<version>"`, `x-frame-taken-at` and `x-frame-checked-at`. Send `If-None-Match` to get `304` when nothing changed. URL-encode the output (`sim-node-01%2FDP-1`). |
| `GET /api/v1/state/stream` | Also carries a `frame` event with the same metadata each time a new frame arrives |

A frame is **stale** when its node is offline, or when it has not been sent or confirmed for 90 s (`HWM_FRAME_STALE_AFTER_MS`, in config as `frameStaleAfterMs`). A stale frame stays available; it shows the last thing the node saw.

Reading frames uses the same access rules as reading the wall. A caller who cannot read an output gets no frame for it, and `404` for its image.

**For Vizzy:** listen for `frame` events on the state stream, or poll `GET /frames?wall=…`. Then fetch only the images whose `version` changed. Build stills from those images, and treat `stale: true` as "not live".

## Where the capture is done

| Platform | Capture |
| --- | --- |
| Linux node (`platform/linux.ts`) | `grim` captures the output from the Wayland compositor: a JPEG, plus a 32-pixel-wide PPM for the thumbnail. This is what the screen actually shows, including anything drawn over the browser. |
| Chrome mode (`platform/desktop.ts`) | DevTools `Page.captureScreenshot` of the page, plus a tiny PNG for the thumbnail |
| Virtual (`platform/sim.ts`) | A 96 × 54 PNG tile whose colour depends on the URL: black when blanked, white while identifying |

## Memory

A 480 × 270 JPEG of a wall page is typically 20–60 kB. A 64-output wall therefore holds about 1–4 MB, whatever the time and however often its screens change.

## Not covered yet

- Legacy (`management: legacy`) nodes send no frames. The old client could take screenshots, but the adapter does not ask it for them.
- The capture interval and thresholds are supervisor options. Desired state does not set them yet.
- Frames are not scrubbed of sensitive content. Anyone who can read a wall can see what it shows.
