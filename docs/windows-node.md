# Windows nodes

The observatory's render nodes are 32 Windows machines managed by Group Policy (GPO). Each drives two screens stacked vertically. This page describes how they run the OVE-HWM supervisor in place of next-ove's Electron client. The code is in [`apps/supervisor/src/platform/windows.ts`](../apps/supervisor/src/platform/windows.ts), with monitor naming in [`windows-monitors.ts`](../apps/supervisor/src/platform/windows-monitors.ts) and the machine helper in [`windows-host.ts`](../apps/supervisor/src/platform/windows-host.ts).

The spec expected Linux nodes, with Windows as an open question (06-node-and-supervisor.md, Q9). The spec, the device protocol and the Facility API do not change for Windows.

## Decisions

### 1. Process model: one process in the user session

The supervisor runs as an ordinary process in the session of the user that Windows logs on automatically. It has no Windows service and no separate agent.

- **A service cannot do the job.** Services run in session 0. They cannot open windows on the screens, and they cannot copy what the screens show. All of the supervisor's work, apart from reboot and power off, needs the user's desktop.
- **A service plus a session agent buys little.** The service would only relaunch the agent and run `shutdown.exe`. It would also need a local channel between the two, with its own authentication. The scheduled task below already relaunches the supervisor, and the session user can already shut the machine down.
- **next-ove works the same way.** Its Electron client runs in the user session and is started by GPO.

Consequences:

- If automatic logon fails, the node stays dark and offline, as it does today. The node then shows the Windows logon screen, which an operator can see.
- Reboot and power off use `shutdown.exe /r` and `/s` (with `/f /t 0`). They need the session user to hold *Shut down the system* (`SeShutdownPrivilege`), which workstation users have by default. GPO must not remove it.
- The node key lives in `C:\ProgramData\OVE-HWM\identity\node.pem`. Only the kiosk user and Administrators may read it (an ACL set by GPO on the folder). Sealing it with the TPM or DPAPI is future work, as it is on Linux.

### 2. Install and auto-start through GPO

The supervisor is compiled to one executable, `ove-hwm-supervisor.exe`, by `bun run --cwd apps/supervisor build:windows`. It embeds the Bun runtime. GPO delivers everything with **Group Policy Preferences**, so no MSI is needed:

| What | GPO setting (Computer Configuration unless noted) |
| --- | --- |
| The executable | Preferences → Files: copy `\\<share>\ove-hwm\ove-hwm-supervisor.exe` to `C:\Program Files\OVE-HWM\` (action *Replace*) |
| Configuration | Preferences → Files: `controller.pub.pem` and `session-url` (one line, the bridge's `ws://…/node` URL) to `C:\ProgramData\OVE-HWM\` |
| Data folder | Preferences → Folders, and File System security: `C:\ProgramData\OVE-HWM` writable by the kiosk user, `identity\` readable only by that user and Administrators |
| Auto-start | Preferences → Scheduled Tasks (*Scheduled Task (At least Windows 7)*): trigger **At log on** of the kiosk user; run as that user, *only when user is logged on*; action `C:\Program Files\OVE-HWM\ove-hwm-supervisor.exe`; settings *If the task fails, restart every 1 minute, up to 999 times*, *Do not start a new instance*, no time limit |
| Automatic logon | Unchanged from today (Winlogon `AutoAdminLogon`) |
| Browser policy key | Registry security on `HKCU\Software\Policies\Google\Chrome` (or `…\Microsoft\Edge`): *Set Value* and *Create Subkey* for the kiosk user. See [Browser policy](#browser-policy). |
| Display settings | Scaling at 100 % on both screens; screens arranged as they are physically (top above bottom); sleep, screen saver and lock disabled; Windows Update active hours outside opening hours |
| Updates | A new version is a new file on the share. GPO copies it at the next boot, before logon, so the running file is never replaced. |

The supervisor runs with no console window: the scheduled task starts it hidden. It logs to standard output, which the task discards. Records still reach the controller as telemetry.

### 3. Stable output identity: position and EDID, never the display number

Windows display numbers (`\\.\DISPLAY1`, "screen 1") and enumeration order can change between boots. next-ove identified a screen by its index in Electron's `getAllDisplays()`, so screen 1 could be the top screen one day and the bottom screen the next. OVE-HWM never uses either.

Windows stores the **arrangement** (where each screen sits on the desktop) for each set of connected monitors, keyed by the monitors' EDIDs. The arrangement therefore survives reboots even when the numbers swap. The supervisor names each monitor from its bounds:

| Layout | Connector names |
| --- | --- |
| Two monitors, one above the other | `TOP`, `BOTTOM` |
| Two monitors side by side | `LEFT`, `RIGHT` |
| One monitor | `MAIN` |
| Any layout, every monitor | `R<row>C<col>`, counted from the top left (`R1C1`, `R2C1`, …) |
| A monitor whose EDID has a serial no other monitor on the node shares | `EDID-<maker><product>-<serial>`, e.g. `EDID-SAM7101-H4ZR100001` |

Rows and columns are bands: two monitors share a row when their vertical centres are less than half the smaller height apart. Offsets of a few pixels and screens of different sizes therefore still line up. Two monitors with the same bounds (mirrored) get no position name at all.

The EDID comes from WMI (`root\wmi WmiMonitorID`). It is matched to the monitor through the monitor's device interface path (`EnumDisplayDevices` with `EDD_GET_DEVICE_INTERFACE_NAME`), which contains the same PnP instance as the WMI entry.

**In the node's record** the outputs carry these names. A Windows machine reports its screens as `TOP` and `BOTTOM` in its enrolment facts, and approving it in the console gives the node exactly those outputs, kept in MongoDB with the machine:

| Output | Connector | Mode |
| --- | --- | --- |
| `obs-node-07/TOP` | `TOP` | `1920x1080@60` |
| `obs-node-07/BOTTOM` | `BOTTOM` | `1920x1080@60` |

Wall setup then places `obs-node-07/TOP` and `obs-node-07/BOTTOM` on the wall like any other outputs.

- **Use `TOP` and `BOTTOM`** for the observatory. If a cable is swapped, or a panel is replaced, the content stays with the position, which is what a wall needs. The supervisor reports the panel's EDID serial in the output's annotations, so a replaced panel is visible.
- **Use `EDID-…` names** only where content must follow a particular panel wherever it is plugged in.
- **If a screen is missing**, the other one is called `MAIN`, so neither `TOP` nor `BOTTOM` is present. Both outputs are then reported absent, and the remaining screen never shows the wrong half of the wall. An `EDID-…` name still finds its panel in this case.

**Desired-state schema:** no change. The connector field already accepts any `[A-Za-z0-9-]+` name, and these names fit. The supervisor ignores case; enrolment records them in upper case. What changes is the convention for Windows nodes: their connectors are `TOP`/`BOTTOM` (or another name above), not DRM names like `DP-1`. A node created another way, such as by the legacy importer with its `DP-<n>` placeholders, needs its outputs and wall positions renamed before it runs the supervisor. Otherwise the supervisor fails those outputs with `connector DP-1 not connected (monitors: TOP/R1C1/…, BOTTOM/R2C1/…)`.

When the arrangement changes while the supervisor runs (a screen unplugged, or settings changed), it reports a `display` record. It also restarts any browser whose monitor moved, placing it on the new bounds. The monitors are enumerated again on every apply and every observed-state report (every 10 s).

### 4. Capture: a GDI copy of the monitor, by a PowerShell helper

Live frames and the `capture` operation should show what the screen actually shows, including a crashed browser, a Windows dialog or an update prompt. The options:

| API | Shows the real screen | Needs native code | Notes |
| --- | --- | --- | --- |
| Windows Graphics Capture (WGC) | Yes | Yes: WinRT plus Direct3D interop | The best option. Needs a small compiled helper, and shows a yellow capture border unless that is turned off (Windows 11) |
| DXGI desktop duplication | Yes | Yes: COM and Direct3D | Fast, per adapter output. Needs a compiled helper |
| GDI `BitBlt` (`Graphics.CopyFromScreen`) | Yes, from the composed desktop | No: .NET Framework, already on every Windows | Slower (tens of ms for 1080p); protected video and some hardware overlays come out black |
| Browser screenshot (`Page.captureScreenshot`) | No: only the page | No | Misses everything outside the page, including a dead browser |

**Chosen: GDI copy**, because it needs no native code. A long-lived Windows PowerShell 5.1 process (`powershell.exe -EncodedCommand`, part of every Windows install) answers requests on standard input. One process serves every request, so there is no PowerShell start-up per frame.

The platform's `screen(o)` returns one grab of the monitor: a raster (RGB, 3 bytes per pixel) at the pixels the monitor is drawn with. Nothing is scaled or re-rendered. The helper copies the monitor's rectangle into a 24-bit bitmap and sends its rows as one base64 line after the JSON reply. That is about 8 MB of text for a 1080p screen, kept out of `ConvertTo-Json`, which is slow on large strings.

The supervisor makes the thumbnail, the preview and the full frame from that one grab, with `downscale`, `thumbOf` and `encodeJpeg` in `frames.ts`. These are pure JS, because native image libraries such as `sharp` cannot be loaded from a `bun build --compile` binary. The `capture` operation is made the same way: one grab, shrunk and encoded as a JPEG on the node.

The same helper enumerates the monitors (with each one's raw EDID from the registry) and reads the machine's serial, maker and model. It uses `Add-Type` with a few `user32.dll` calls, compiled on the node by .NET. If `Add-Type` is blocked (PowerShell Constrained Language Mode), enumeration falls back to `System.Windows.Forms.Screen`: bounds still work, so `TOP`/`BOTTOM` still work, but `EDID-…` names do not.

If a screen copy fails, the supervisor uses the browser's page screenshot for that grab and reports a `display` warning. Setting `OVE_CAPTURE=page` always uses the page screenshot. The page screenshot is always taken unscaled, at the page's own size: DevTools `Page.captureScreenshot` with a `clip.scale` makes Chrome lay the page out at another size for a moment, and the screen visibly flashes.

If GDI turns out to be too slow or shows black on the real hardware, the next step is a small signed WGC helper behind the same `WindowsHost` interface.

## Browser

One Chrome per output, or Edge if Chrome is not installed (`OVE_BROWSER` picks the executable). Each is started with `--kiosk --window-position=<x>,<y> --window-size=<w>,<h>` at its monitor's bounds, its own persistent profile under `C:\ProgramData\OVE-HWM\profiles`, and `--remote-debugging-pipe`. From there the code is the Linux platform's: console, exceptions, load state, crash restart with back-off, identify, blank and reload over the DevTools pipe. After start the supervisor asks the browser where its window is. If the window is not on its monitor, it moves it there and makes it full screen again.

next-ove's windows were full screen but not kiosk, so a mouse or keyboard could leave them. Kiosk cannot be left that way.

### Browser policy

The Linux node writes a managed policy file. On Windows, Chrome and Edge read policy from the registry, so the supervisor writes the same policy (URL allowlist and blocklist, DevTools, downloads, extensions, sign-in, sync) to `HKCU\Software\Policies\Google\Chrome` (or `…\Microsoft\Edge`) with `reg.exe`. Lists are subkeys of values `1`, `2`, …

- That key is read-only for users by default, so GPO must grant the kiosk user write access to it (see the table above). Without it, the `policies` field is acknowledged as `failed` with the `reg.exe` error.
- Machine policy (`HKLM`) wins over user policy. GPO may set a baseline there, but must not set the policies the supervisor manages, or the desired state has no effect.

## Enrolment

The machine enrols like any other ([enrolment.md](enrolment.md)). Every Windows node gets the same GPO settings: the node id is the host name in lower case (`OBS-PC-07` → `obs-pc-07`), unless `OVE_NODE_ID` is set.

Until it is approved, each monitor shows **Waiting for enrolment** with the enrolment code, the node id and the monitor's name (`TOP`, `BOTTOM`). The page is the same one the Linux node shows.

`facts()` reports:

| Fact | Source |
| --- | --- |
| Host name | Bun (`os.hostname`) |
| Serial | `Win32_BIOS.SerialNumber`, read once at start |
| Model | `Win32_ComputerSystem` maker and model, read once at start |
| MACs | Every non-loopback network interface (Bun's `os.networkInterfaces`) |
| OS | `Windows <version>` |
| Monitors | Each named monitor, with its first name (`TOP`, `BOTTOM`), `<w>x<h>@60` (the refresh rate is not read; 60 Hz is assumed, as on Linux), its bounds on the desktop, and its EDID maker, model and serial |

The EDID comes from the raw bytes the display driver stores in the registry (`HKLM\SYSTEM\CurrentControlSet\Enum\DISPLAY\<id>\<instance>\Device Parameters\EDID`), decoded by the same `parseEdid` as on Linux. When those bytes cannot be read, it comes from WmiMonitorID's strings instead. `facts()` uses the monitors as they were last enumerated, so it costs nothing to call.

## Metrics and records

| Metric | Source |
| --- | --- |
| Uptime, memory | Bun (`os.uptime`, `os.freemem`) |
| CPU | Bun (`os.cpus()` times, difference between two reports) |
| Disk free | `statfs` of `C:\ProgramData\OVE-HWM` |
| Clock offset | `w32tm /query /status /verbose` (*Phase Offset*), at most once a minute |
| Temperature | Not read: WMI thermal zones need administrator rights and are often missing |

Records: browser console, exceptions, loads and crashes as on Linux, plus `display` records for monitor changes, window moves and failed screen copies. The Windows event log (driver resets, application crashes) is not followed yet.

## Not verified: needs a Windows machine

Everything below was written without a Windows machine. The monitor naming, the policy commands and the platform logic have unit tests on macOS with a fake host (`apps/supervisor/test/windows.test.ts`).

1. `bun build --compile --target=bun-windows-x64` produces a working executable, and Bun's `spawn` with `--remote-debugging-pipe` gives Chrome its fd 3 and fd 4 on Windows. **This is the largest risk.** On Windows, Chrome finds descriptors 3 and 4 through the C runtime's table of inherited handles. Node fills that table (Puppeteer's pipe mode relies on it), but it is not known whether Bun does. If Bun cannot, the browser must be driven over `--remote-debugging-port` on `127.0.0.1` instead, with a random port and a check of the browser's identity.
2. The PowerShell helper: starts with `-EncodedCommand` (about 15 000 characters, within the 32 767-character command-line limit) under the site's execution policy and AppLocker or WDAC rules, compiles its `Add-Type` block, reads replies line by line, and returns EDIDs from `WmiMonitorID` that match the device paths.
3. `SetProcessDpiAwarenessContext` succeeds in `powershell.exe`, so bounds and copies are in physical pixels. With scaling at 100 % this does not matter.
4. Chrome or Edge with `--kiosk --window-position` opens full screen on the right monitor, including the one at negative coordinates. `Browser.setWindowBounds` can move a kiosk window if it opened in the wrong place.
5. `CopyFromScreen` shows the browser's content and not black, on the observatory's GPUs. One grab per screen, including the 8 MB base64 line through the pipe and the conversion to RGB, takes well under the 2 s frame interval for two screens.
6. The browser reads policy written to `HKCU\Software\Policies\…`, the GPO grants write access there, and nothing in `HKLM` overrides it.
7. `shutdown.exe /r /f /t 0` and `/s /f /t 0` work from the kiosk user under the site's GPO.
8. The scheduled task starts the supervisor at logon, hidden, and restarts it after it exits.
9. The node key folder's ACL keeps other users out.
10. Windows keeps the arrangement across reboots and display driver updates, and swapping cables between the two screens leaves `TOP` as the top screen.
11. The `serial` (BIOS), model and MAC values match what IT records, so the console can match a machine to a known node.
12. The kiosk user can read the monitors' `EDID` values under `HKLM\SYSTEM\CurrentControlSet\Enum\DISPLAY` (normally readable by all users), and `parseEdid` gives the panels' real maker, model and serial.
13. Chrome and Edge accept `data:*` in `URLAllowlist` from the `HKCU` policy key, so the wall setup pattern page loads.
