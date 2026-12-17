import type { KeyObject } from 'node:crypto';
import type { DesiredState } from '@ove/spec-schema';
import type { Store } from '@ove/store';
import type { Bus } from './bus';
import type { Topology } from './topology';

export type Config = {
  dev: boolean;
  /** Public base URL of the controller, for links in emails and capture URLs. */
  publicUrl: string;
  consoleUrl: string;
  /** Trust a client-certificate subject header set by the TLS-terminating proxy (05-facility-api.md, authentication). */
  clientCertHeader: string | null;
  staleAfterS: number;
  nodeOfflineAfterS: number;
  alertIntervalMs: number;
  rateLimitPerSecond: number;
  /** A live frame with no confirmation from its node for this long is reported stale. */
  frameStaleAfterMs: number;
  /** At most this many outputs are watched (sending full-size frames) at once, across all watchers. */
  frameWatchMax: number;
  build: string;
};

export const defaultConfig = (over: Partial<Config> = {}): Config => ({
  dev: false,
  publicUrl: 'http://127.0.0.1:8080',
  consoleUrl: 'http://127.0.0.1:3000',
  clientCertHeader: null,
  staleAfterS: 60,
  nodeOfflineAfterS: 120,
  alertIntervalMs: 15000,
  rateLimitPerSecond: 50,
  frameStaleAfterMs: 90_000,
  frameWatchMax: 16,
  build: 'dev',
  ...over
});

export type Ctx = {
  config: Config;
  store: Store;
  bus: Bus;
  clock: () => Date;
  keys: { privateKey: KeyObject; publicKey: KeyObject };
  /** Secrets the controller holds for bridges (PJLink passwords, legacy keys), by `secret_ref`. Never in the configuration. */
  secrets: Map<string, string>;
  topo: Topology | null;
  desired: DesiredState | null;
  mailer: Mailer;
};

export type Mail = { to: string[]; subject: string; text: string };
export interface Mailer {
  send(mail: Mail): Promise<void>;
}
