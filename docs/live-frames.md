# Live frames

OVE-HWM is the only software that runs on the render nodes, so it is the only party that can see what each screen shows. Live frames give the console, and Vizzy, a recent picture of every output without the controller being sent a stream of identical images.

This adds to the spec, which had no screen previews. The old hardware manager (next-ove) showed one. Its bridge polled every client every 60 s for Electron `desktopCapturer` thumbnails (150 × 150 PNG, base64 in JSON), whether or not they had changed.

## Two sizes

| Size | When the node sends it | Default size | Kept by the controller |
| --- | --- | --- | --- |
| **Preview** | Always, when the screen changed enough | 320 × 180 (at most 960 × 540) | Always: the latest one per output |
| **Full** | Only while someone holds a watch lease on the output, when it changed enough | The pixels the output is drawn with, e.g. 1920 × 1080 on a node (at most 3840 × 2160) | While watched, and 10 s after |

A wall of 64 outputs therefore holds 64 small previews, plus a handful of full images for the screens someone is looking at right now.

## How it works

1. **The node captures.** Every 2 s (`intervalMs`) the supervisor grabs each enabled output once, at the pixels it is drawn with. From that one grab it makes a 32 × 18 greyscale thumbnail, the preview and, when watched, the full-size frame. It shrinks the images itself, by averaging pixels, and never asks the platform to render the screen at another size (see Chrome mode below).
2. **The node compares.** It compares the thumbnail with the one from the last frame it sent. It sends a new frame only when the picture changed enough:
   - the mean difference over the thumbnail is at least 0.4 % (`meanThreshold` 0.004), or
   - any one cell changed by at least 12 % (`cellThreshold` 0.12). This catches a small area that changed a lot, such as a dialog or an error message.
3. **Otherwise it confirms.** At most every 30 s (`confirmEveryMs`) it sends a small `frame_unchanged` message, so the controller knows the frame it holds is still current.
4. **Watched outputs.** While an output is watched, the node checks it every second (`watchIntervalMs`). When it changed, the node sends a full-size frame as well, made from the same grab.
5. **The controller keeps the latest frames in memory.** It never writes them to the store or to disk, and a restart starts with none. Each new image gets a new version number. Versions start from the clock, so a restarted controller never reuses one.
6. **Clients fetch images when they need them**, and only when the version changed.

A node sends frames only while its session is up. When it reconnects, it sends every output again in full, and the controller tells it again which outputs are watched.

## Watch leases

A client that wants full-size frames, such as the console's screen panel or Vizzy making a still, takes a lease:

```http
POST /api/v1/frames/watches        { "outputs": ["obs-node-01/DP-1"], "ttl_s": 30 }   → 201 FrameWatch
PUT  /api/v1/frames/watches/{id}   { "ttl_s": 30 }                                   → 200 FrameWatch
DELETE /api/v1/frames/watches/{id}                                                   → 204
```

- **Expiry.** A lease ends by itself after `ttl_s` (1–60 s). Renew it while the image is on screen, and delete it when done. A page that closes without saying so costs at most one TTL of full-size frames.
- **Whole walls.** `{ "wall": "…" }` instead of `outputs` watches every output of a wall that has live frames.
- **Budget.** The controller watches at most 16 outputs at once across all leases (`HWM_FRAME_WATCH_MAX`). A lease that would go past that is refused with `429 rate_limited`, with details `{ limit, watched }`. Leases on the same output share it.
- **Access.** Watching needs read access to every output. A lease belongs to whoever took it, and only they can renew or end it.
- **Node notification.** The controller sends each node a `frame_watch` message: the whole list of its watched outputs, with how much longer each is watched, relative (`for_ms`) so clocks need not agree. It sends this when a lease starts, is renewed or ends, and when the node connects. The node stops full-size frames by itself when that time runs out, even if it lost the controller.
- **Memory only.** Leases live only in the controller's memory. After a controller restart, renewing returns 404, and the client takes a new lease (the console does this).

## Transport and compression

- **Binary messages.** Images travel as binary WebSocket messages, not base64 in JSON, which is a third smaller. The layout is a 4-byte big-endian header length, a JSON header (`FrameHeader`: output, size, taken_at, mime, width, height, change), then the image bytes.
- **Through the bridge.** A node behind a bridge has its binary messages wrapped as `0x01`, the stream ID's length, the stream ID, then the message untouched. The bridge does not decode them.
- **Format.** JPEG, quality 70 for previews and 80 for full frames, encoded by the supervisor in plain JavaScript (`jpeg-js`). WebP would be about a quarter smaller. But encoding it needs a native or WebAssembly library, and the supervisor is a single compiled binary: `sharp`, for one, cannot be loaded from a `bun build --compile` binary. JPEG works the same on Linux, Windows and macOS.
- **Limits.** A preview is at most 960 × 540 and 512 kB; a full frame at most 3840 × 2160 and 4 MB. The controller refuses frames over these limits, frames for outputs the node does not own, and more than 5 frames per second for one output and size.

## Facility API

| Route | Returns |
| --- | --- |
| `GET /api/v1/frames?wall=&node=&output=` | The metadata of every frame the caller may read, in wall order: `output`, `node`, `wall`, `c`, `r`, `taken_at`, `checked_at`, `width`, `height`, `mime`, `version`, `change`, `stale`, `full` (`{taken_at, width, height, mime, version}` or null), `watched_until` |
| `GET /api/v1/frames/{output}/image?size=preview\|full` | The image. ETag `"<version>"` for the preview, `"f<version>"` for the full image; send `If-None-Match` to get `304`. `x-frame-size` says which size was served: asking for `full` when there is none serves the preview. URL-encode the output (`sim-node-01%2FDP-1`). |
| `POST/PUT/DELETE /api/v1/frames/watches…` | Watch leases, above |
| `GET /api/v1/state/stream` | Also carries a `frame` event with the same metadata each time a new image arrives |

A frame is **stale** when its node is offline, or when it has not been sent or confirmed for 90 s (`HWM_FRAME_STALE_AFTER_MS`). A stale frame stays available; it shows the last thing the node saw.

**For Vizzy:** use the previews for overviews, from `frame` events on the state stream or by polling `GET /frames?wall=…`. For a still at full resolution, take a lease on the outputs it needs and wait for `full.version` to appear. Fetch `?size=full`, then end the lease. Treat `stale: true` as "not live".

## Where the capture is done

| Platform | Capture |
| --- | --- |
| Linux node (`platform/linux.ts`) | `grim` copies the output from the Wayland compositor as raw PPM at its own resolution. This is what the screen actually shows, including anything drawn over the browser. |
| Chrome mode (`platform/desktop.ts`) | DevTools `Page.captureScreenshot` as PNG, with no clip and no scale. A full frame is the window's own pixels, 960 × 540 for a quarter-size window on a Retina screen. |
| Virtual (`platform/sim.ts`) | A flat tile a quarter of the mode's size, whose colour depends on the URL: black when blanked, white while identifying |

**Why there is no clip or scale in Chrome mode.** If `Page.captureScreenshot` is given a `clip` with its own `scale`, Chrome emulates that size while it captures. The window is drawn at, say, 160 × 90 for a moment and then switches back, and that shows as a flash. With previews and thumbnails taken that way every 2 s, the windows flashed constantly. Chrome's screencast showed composited frames at 160 × 90, 16 × 9 and 960 × 540 during such captures. With unscaled captures it shows only the window's own 480 × 270.
| Windows | Not written yet; see below |

## Windows

The observatory's nodes today are 32 GPO-managed Windows machines, with two screens each, stacked. next-ove runs there as an Electron app in the user session. A Windows platform for the supervisor needs to settle these points before capture works:

- **Where capture runs.** A Windows service runs in session 0 and cannot see the desktop. Capture, like the browser windows, has to run in the signed-in user's session: the supervisor itself, or a helper it talks to.
- **Which screen is which.** Windows display numbers are not stable between boots. Outputs should be matched by something that is: the monitor's position (top or bottom, from its bounds), or its EDID serial. next-ove used the order of `screen.getAllDisplays()` and nothing more.
- **Capture API.** For example Windows Graphics Capture or DXGI desktop duplication per monitor, or the browser's own screenshot as in Chrome mode, which misses anything drawn over the browser.

## Not covered yet

- A Windows node platform (above).
- Legacy (`management: legacy`) nodes send no frames. The old client can take screenshots, but the adapter does not ask it for them.
- The capture interval, thresholds and sizes are supervisor options. Desired state does not set them yet.
- Frames are not scrubbed of sensitive content. Anyone who can read a wall can see what it shows.
