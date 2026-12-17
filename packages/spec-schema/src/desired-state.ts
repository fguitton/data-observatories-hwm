// Schemas for the configuration (04-desired-state.md): sites, rooms, walls, nodes, policies, image rings and models,
// kept in MongoDB as one versioned document and edited through the facility API.
import { z } from 'zod';
import { Id, PanelProtocol } from '@ove/facility-api';

const Duration = z.string().regex(/^P(T(\d+H)?(\d+M)?(\d+S)?)$/, 'ISO 8601 duration such as PT4H');
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const Fingerprint = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'sha256:<64 hex>');
const Mac = z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i);
const Mode = z.string().regex(/^\d+x\d+@\d+$/);

export const SiteFile = z.strictObject({
  id: Id,
  name: z.string(),
  time_source: z.string().optional(),
  bridges: z.array(z.strictObject({ id: Id, fingerprint: Fingerprint, segments: z.array(z.string()).default([]) })).min(1),
  relays: z.array(z.strictObject({ id: Id, fingerprint: Fingerprint, segments: z.array(z.string()) })).default([]),
  maintenance_windows: z.array(z.strictObject({ rooms: z.array(Id), when: z.string() })).default([]),
  stale_after_s: z.int().positive().default(60)
});

export const RoomPanel = z.strictObject({
  id: Id,
  model: z.string(),
  protocol: PanelProtocol,
  host: z.string(),
  port: z.int().min(1).max(65535).optional(),
  mdc_id: z.int().min(0).max(254).optional(),
  serial: z.string().optional(),
  secret_ref: z.string().optional(),
  input: z.string().optional(),
  position: z.strictObject({ wall: Id, c: z.int().min(1), r: z.int().min(1) }).optional()
});

export const RoomFile = z.strictObject({
  id: Id,
  site: Id,
  name: z.string(),
  walls: z.array(Id).default([]),
  manual_change_grace: z.union([z.literal('until_next_transition'), Duration]).default('PT4H'),
  schedule: z
    .strictObject({
      timezone: z.string().default('UTC'),
      weekly: z.array(z.strictObject({ days: z.array(Weekday).min(1), on: HHMM, off: HHMM })).default([])
    })
    .default({ timezone: 'UTC', weekly: [] }),
  sequences: z
    .strictObject({
      room_on: z
        .strictObject({
          wake_stagger_s: z.number().min(0).default(2),
          wait_supervisors_s: z.number().min(0).default(180),
          panel_stagger_s: z.number().min(0).default(1),
          input: z.string().optional()
        })
        .default({ wake_stagger_s: 2, wait_supervisors_s: 180, panel_stagger_s: 1 }),
      room_off: z
        .strictObject({ blank_first: z.boolean().default(true), panel_stagger_s: z.number().min(0).default(1) })
        .default({ blank_first: true, panel_stagger_s: 1 })
    })
    .default({
      room_on: { wake_stagger_s: 2, wait_supervisors_s: 180, panel_stagger_s: 1 },
      room_off: { blank_first: true, panel_stagger_s: 1 }
    }),
  panels: z.array(RoomPanel).default([])
});

export const WallFile = z.strictObject({
  id: Id,
  room: Id,
  name: z.string(),
  grid: z.strictObject({ cols: z.int().min(1).max(64), rows: z.int().min(1).max(64) }),
  screen_px: z.strictObject({ w: z.int().positive(), h: z.int().positive() }),
  screen_mm: z.strictObject({ w: z.number().positive(), h: z.number().positive() }).optional(),
  url_template: z.string().includes('{c}').includes('{r}'),
  policy: Id,
  /** `"c:r"` → `node/connector` */
  positions: z.record(z.string().regex(/^\d+:\d+$/), z.string().regex(/^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9-]+$/))
});

export const NodeFile = z.strictObject({
  id: Id,
  site: Id,
  management: z.enum(['supervisor', 'legacy']).default('supervisor'),
  serial: z.string(),
  mac: Mac,
  ip: z.string().optional(),
  segment: z.string(),
  /** SHA-256 of the node key's SPKI. Usually set by enrolment in the console; a node without one waits to be enrolled. */
  fingerprint: Fingerprint.optional(),
  model: z.string(),
  outputs: z.array(z.strictObject({ connector: z.string().regex(/^[A-Za-z0-9-]+$/), mode: Mode, rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0) })).min(1),
  image_ring: z.string(),
  /** Legacy nodes only: ove-client displayId → connector (e.g. `"0": DP-1`), from the importer. */
  legacy: z.strictObject({ port: z.int().default(3334), secret_ref: z.string(), displays: z.record(z.string(), z.string()) }).optional()
});

export const PolicyFile = z.strictObject({
  id: Id,
  url_allowlist: z.array(z.url()).min(1),
  devtools_for_users: z.boolean().default(false),
  extensions: z.boolean().default(false),
  downloads: z.boolean().default(false),
  password_manager: z.boolean().default(false),
  first_run_prompts: z.boolean().default(false)
});

export const ImagesFile = z.strictObject({
  rings: z.record(z.string(), z.strictObject({ version: z.string(), nodes: z.array(Id).optional(), update_window: z.string().optional() })),
  rollback_after_s: z.int().positive().default(600)
});

export const ModelsFile = z.strictObject({
  panels: z.record(z.string(), z.strictObject({ protocol: PanelProtocol, inputs: z.array(z.string()), temp_warn_c: z.number().optional(), temp_max_c: z.number().optional() })).default({}),
  nodes: z.record(z.string(), z.strictObject({ outputs: z.int().positive(), temp_warn_c: z.number().optional() })).default({})
});

export type SiteFile = z.infer<typeof SiteFile>;
export type RoomFile = z.infer<typeof RoomFile>;
export type RoomPanel = z.infer<typeof RoomPanel>;
export type WallFile = z.infer<typeof WallFile>;
export type NodeFile = z.infer<typeof NodeFile>;
export type PolicyFile = z.infer<typeof PolicyFile>;
export type ImagesFile = z.infer<typeof ImagesFile>;
export type ModelsFile = z.infer<typeof ModelsFile>;

/** The whole configuration, as stored and as exported or imported. */
export const ConfigBundle = z.strictObject({
  sites: z.array(SiteFile).default([]),
  rooms: z.array(RoomFile).default([]),
  walls: z.array(WallFile).default([]),
  nodes: z.array(NodeFile).default([]),
  policies: z.array(PolicyFile).default([]),
  images: ImagesFile.default({ rings: {}, rollback_after_s: 600 }),
  models: ModelsFile.default({ panels: {}, nodes: {} })
});
export type ConfigBundle = z.infer<typeof ConfigBundle>;
/** The kinds of object a configuration holds; `images` and `models` are one object each. */
export const CONFIG_LISTS = ['sites', 'rooms', 'walls', 'nodes', 'policies'] as const;
export type ConfigList = (typeof CONFIG_LISTS)[number];
export const CONFIG_OBJECTS = { sites: SiteFile, rooms: RoomFile, walls: WallFile, nodes: NodeFile, policies: PolicyFile } as const;

/** The whole configuration at one version. */
export type DesiredState = {
  revision: string;
  sites: SiteFile[];
  rooms: RoomFile[];
  walls: WallFile[];
  nodes: NodeFile[];
  policies: PolicyFile[];
  images: ImagesFile;
  models: ModelsFile;
};
