import { z } from 'zod';
import { Id, Time } from './common';

/**
 * The latest picture of one output, as its node last sent it. Nodes capture every output every few seconds and send
 * a new frame only when it differs enough from the last one they sent; between frames they confirm, now and then,
 * that the screen is unchanged (`checked_at`). The controller keeps only the latest frame per output, in memory: a
 * frame is a recent view of the room, not a record. It is gone after a controller restart until the node sends again.
 */
export const Frame = z.object({
  output: Id,
  node: Id,
  wall: Id.nullable(),
  c: z.int().nullable(),
  r: z.int().nullable(),
  /** When the node captured this image. */
  taken_at: Time,
  /** The last time the node checked the screen and found it unchanged (or `taken_at`). */
  checked_at: Time,
  width: z.int(),
  height: z.int(),
  mime: z.enum(['image/jpeg', 'image/webp', 'image/png']),
  /** Rises with every new image for this output; also the image's ETag. */
  version: z.int(),
  /** How different this image was from the previous one, 0–1 (mean absolute difference of a 32×18 greyscale thumbnail). */
  change: z.number(),
  /** No confirmation for longer than the freshness limit, or the node is not connected: the image may not be what the screen shows now. */
  stale: z.boolean(),
  /**
   * The full-size image, held only while someone watches the output (see FrameWatch) and briefly after.
   * Fetch it with `?size=full`; its ETag is `"f<version>"`.
   */
  full: z.object({ taken_at: Time, width: z.int(), height: z.int(), mime: z.enum(['image/jpeg', 'image/webp', 'image/png']), version: z.int() }).nullable(),
  /** Until when the output is watched, by anyone; null when it is not. */
  watched_until: Time.nullable()
});
export type Frame = z.infer<typeof Frame>;

export const FrameQuery = z.object({
  wall: Id.optional(),
  node: Id.optional(),
  output: Id.optional()
});

/**
 * A lease asking the nodes for full-size frames of some outputs. It expires on its own after `ttl_s`; renew it while
 * the images are on screen, and delete it when done. The controller caps how many outputs are watched at once.
 */
export const FrameWatchRequest = z
  .object({
    outputs: z.array(Id).min(1).max(64).optional(),
    wall: Id.optional(),
    ttl_s: z.int().min(1).max(60).default(30)
  })
  .refine((v) => !!v.outputs !== !!v.wall, { message: 'give either outputs or wall' });
export type FrameWatchRequest = z.infer<typeof FrameWatchRequest>;

export const FrameWatchRenew = z.object({ ttl_s: z.int().min(1).max(60).default(30) });

export const FrameWatch = z.object({
  id: z.string(),
  outputs: z.array(Id),
  created_at: Time,
  expires_at: Time
});
export type FrameWatch = z.infer<typeof FrameWatch>;

export const FrameImageQuery = z.object({ size: z.enum(['preview', 'full']).default('preview') });
