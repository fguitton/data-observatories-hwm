// What the Windows platform asks of the machine that Bun cannot answer itself: the monitors with their bounds and
// EDIDs, and a copy of what a monitor shows. `PowerShellHost` answers from one long-lived Windows PowerShell 5.1
// process (part of every Windows 10/11 install), so nothing native is shipped. NOT verified on Windows: see
// docs/windows-node.md.
import { spawn, type ChildProcess } from 'node:child_process';
import type { Raster } from '../frames';
import type { WmiMonitor, RawMonitor } from './windows-monitors';

/** A GDI grab: rows of B, G, R, each padded to `stride` bytes. */
export type ScreenGrab = { width: number; height: number; stride: number; bgr: Uint8Array };

export interface WindowsHost {
  monitors(): Promise<{ monitors: RawMonitor[]; edids: WmiMonitor[] }>;
  /** One copy of a rectangle of the desktop (physical pixels) at its own size, unscaled. */
  grab(rect: { x: number; y: number; width: number; height: number }): Promise<ScreenGrab>;
  /** BIOS serial (Win32_BIOS), maker and model (Win32_ComputerSystem). */
  machine(): Promise<{ serial: string; maker: string; model: string }>;
  close(): void;
}

// Kept to Windows PowerShell 5.1 and C# 5 (the compiler Add-Type uses there): no string interpolation in the C#.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$native = $true
try {
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class OveDisplays {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct DISPLAY_DEVICE { public int cb; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString; public int StateFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey; }
  public delegate bool MonitorEnumProc(IntPtr h, IntPtr hdc, ref RECT r, IntPtr d);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr d);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr h, ref MONITORINFOEX mi);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string dev, uint i, ref DISPLAY_DEVICE dd, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
  public static List<object[]> Monitors() {
    var list = new List<object[]>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr h, IntPtr hdc, ref RECT r, IntPtr d) {
      var mi = new MONITORINFOEX(); mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (!GetMonitorInfo(h, ref mi)) return true;
      var dd = new DISPLAY_DEVICE(); dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
      string path = EnumDisplayDevices(mi.szDevice, 0, ref dd, 1) ? dd.DeviceID : null;
      list.Add(new object[] { mi.szDevice, mi.rcMonitor.Left, mi.rcMonitor.Top, mi.rcMonitor.Right - mi.rcMonitor.Left, mi.rcMonitor.Bottom - mi.rcMonitor.Top, (mi.dwFlags & 1) != 0, path });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@
  # per-monitor DPI aware v2, so bounds and copies are in physical pixels
  [void][OveDisplays]::SetProcessDpiAwarenessContext([IntPtr](-4))
} catch { $native = $false }

function Text($a) { if ($a -eq $null) { return '' }; -join ($a | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ }) }

# The monitor's EDID as the display driver stored it, under the same PnP instance as its WmiMonitorID entry
function Read-Edid($inst) {
  try {
    $key = 'HKLM:\SYSTEM\CurrentControlSet\Enum\' + ($inst -replace '_\d+$', '') + '\Device Parameters'
    $b = (Get-ItemProperty -Path $key -Name EDID).EDID
    if ($b) { return [Convert]::ToBase64String([byte[]]$b) }
  } catch {}
  return $null
}

function Get-Monitors {
  if ($native) {
    $ms = @([OveDisplays]::Monitors() | ForEach-Object { @{ device = $_[0]; x = $_[1]; y = $_[2]; width = $_[3]; height = $_[4]; primary = $_[5]; path = $_[6] } })
  } else {
    $ms = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ device = $_.DeviceName; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; primary = $_.Primary; path = $null } })
  }
  $es = @()
  try {
    $es = @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID | ForEach-Object { @{ instance = $_.InstanceName; manufacturer = (Text $_.ManufacturerName); product = (Text $_.ProductCodeID); serial = (Text $_.SerialNumberID); name = (Text $_.UserFriendlyName); edid = (Read-Edid $_.InstanceName) } })
  } catch {}
  return @{ monitors = $ms; edids = $es; native = $native }
}

# One grab of the monitor at its own pixels, nothing re-rendered: rows of B, G, R, padded to Stride bytes. The bytes
# go on their own line after the reply (base64), not through ConvertTo-Json, which is slow on megabytes.
function Grab-Screen($r) {
  $w = [int]$r.width; $h = [int]$r.height
  $fmt = [System.Drawing.Imaging.PixelFormat]::Format24bppRgb
  $bmp = New-Object System.Drawing.Bitmap $w, $h, $fmt
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try { $g.CopyFromScreen([int]$r.x, [int]$r.y, 0, 0, $bmp.Size) } finally { $g.Dispose() }
  $d = $bmp.LockBits((New-Object System.Drawing.Rectangle 0, 0, $w, $h), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, $fmt)
  try {
    $bytes = New-Object byte[] ($d.Stride * $h)
    [Runtime.InteropServices.Marshal]::Copy($d.Scan0, $bytes, 0, $bytes.Length)
    $stride = $d.Stride
  } finally { $bmp.UnlockBits($d); $bmp.Dispose() }
  $script:payload = [Convert]::ToBase64String($bytes)
  return @{ width = $w; height = $h; stride = $stride; payload = $true }
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
  $id = $null
  $script:payload = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    switch ($req.cmd) {
      'monitors' { $res = Get-Monitors }
      'grab' { $res = Grab-Screen $req }
      'machine' {
        $cs = Get-CimInstance Win32_ComputerSystem
        $res = @{ serial = [string](Get-CimInstance Win32_BIOS).SerialNumber; maker = [string]$cs.Manufacturer; model = [string]$cs.Model }
      }
      default { throw "unknown command $($req.cmd)" }
    }
    [Console]::Out.WriteLine((@{ id = $id; ok = $true; result = $res } | ConvertTo-Json -Compress -Depth 6))
    if ($script:payload -ne $null) { [Console]::Out.WriteLine($script:payload) }
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
`;

/** GDI's Format24bppRgb rows (B, G, R, each row padded to `stride` bytes) to a packed RGB raster. */
export function bgrToRaster(bgr: Uint8Array, width: number, height: number, stride: number): Raster {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const s = y * stride;
    const d = y * width * 3;
    for (let x = 0; x < width * 3; x += 3) {
      rgb[d + x] = bgr[s + x + 2]!;
      rgb[d + x + 1] = bgr[s + x + 1]!;
      rgb[d + x + 2] = bgr[s + x]!;
    }
  }
  return { width, height, rgb };
}

/** PowerShell's -EncodedCommand: base64 of UTF-16LE. Execution policy applies to script files, not to this. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** PowerShell's ConvertTo-Json writes a one-element array as the element itself on some paths; take either. */
const list = <T>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class PowerShellHost implements WindowsHost {
  private proc: ChildProcess | null = null;
  private id = 0;
  private pending = new Map<number, Pending>();
  private buf = '';
  private closed = false;
  /** A reply whose bytes follow on the next line. */
  private awaiting: { q: Pending; result: Record<string, unknown> } | null = null;

  constructor(private exe = 'powershell.exe', private timeoutMs = 15000) {}

  private start() {
    const p = spawn(this.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShell(SCRIPT)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc = p;
    this.buf = '';
    this.awaiting = null;
    p.stdout!.setEncoding('utf8');
    p.stdout!.on('data', (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.dispatch(line);
      }
    });
    const fail = (why: string) => {
      if (this.proc !== p) return;
      this.proc = null;
      for (const q of this.pending.values()) {
        clearTimeout(q.timer);
        q.reject(new Error(why));
      }
      this.pending.clear();
      this.awaiting?.q.reject(new Error(why));
      this.awaiting = null;
    };
    p.on('exit', (code) => fail(`PowerShell helper exited (${code})`));
    p.on('error', (e) => fail(`PowerShell helper failed: ${e.message}`));
  }

  private dispatch(line: string) {
    if (this.awaiting) {
      const { q, result } = this.awaiting;
      this.awaiting = null;
      q.resolve({ ...result, payload: line });
      return;
    }
    let m: { id?: number; ok?: boolean; result?: unknown; error?: string };
    try {
      m = JSON.parse(line);
    } catch {
      return; // a stray line (a warning, a banner) is not a reply
    }
    const q = m.id != null ? this.pending.get(m.id) : undefined;
    if (!q) return;
    this.pending.delete(m.id!);
    clearTimeout(q.timer);
    const result = m.result as Record<string, unknown> | undefined;
    if (m.ok && result?.payload === true) this.awaiting = { q, result };
    else if (m.ok) q.resolve(m.result);
    else q.reject(new Error(m.error ?? 'PowerShell helper error'));
  }

  private call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('PowerShell helper closed'));
    if (!this.proc) this.start();
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`PowerShell helper: ${cmd} timed out`));
        // a wedged helper is replaced on the next call
        this.proc?.kill();
        this.proc = null;
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin!.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    });
  }

  async monitors() {
    const r = await this.call<{ monitors: unknown; edids: unknown }>('monitors');
    return { monitors: list(r.monitors as RawMonitor | RawMonitor[]), edids: list(r.edids as WmiMonitor | WmiMonitor[]) };
  }

  async grab(rect: { x: number; y: number; width: number; height: number }): Promise<ScreenGrab> {
    const r = await this.call<{ width: number; height: number; stride: number; payload: string }>('grab', rect);
    return { width: r.width, height: r.height, stride: r.stride, bgr: Buffer.from(r.payload, 'base64') };
  }

  async machine() {
    const r = await this.call<{ serial: string | null; maker: string | null; model: string | null }>('machine');
    return { serial: (r.serial ?? '').trim(), maker: (r.maker ?? '').trim(), model: (r.model ?? '').trim() };
  }

  close() {
    this.closed = true;
    this.proc?.kill();
    this.proc = null;
  }
}
