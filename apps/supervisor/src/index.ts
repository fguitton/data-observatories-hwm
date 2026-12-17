export { Supervisor, SUPERVISOR_VERSION, type SupervisorOptions } from './supervisor';
export { SimPlatform, type SimPlatformOptions } from './platform/sim';
export { LinuxPlatform } from './platform/linux';
export { DesktopPlatform, DEFAULT_CHROME, type DesktopPlatformOptions } from './platform/desktop';
export { TelemetryBuffer } from './buffer';
export type { Platform, RawRecord, HostMetrics } from './platform/types';
export { FrameWatcher, thumbDiff, thumbOf, pngThumb, ppmThumb, decodePng, decodePpm, downscale, encodeJpeg, encodePng, solidRaster, THUMB_W, THUMB_H, type EncodedImage, type FrameOptions, type Raster } from './frames';
