export { Supervisor, SUPERVISOR_VERSION, type SupervisorOptions } from './supervisor';
export { SimPlatform, type SimPlatformOptions } from './platform/sim';
export { LinuxPlatform } from './platform/linux';
export { DesktopPlatform, DEFAULT_CHROME, type DesktopPlatformOptions } from './platform/desktop';
export { TelemetryBuffer } from './buffer';
export type { Platform, RawRecord, HostMetrics } from './platform/types';
export { FrameWatcher, thumbDiff, pngThumb, ppmThumb, encodePng, THUMB_W, THUMB_H, type FrameImage, type FrameOptions } from './frames';
