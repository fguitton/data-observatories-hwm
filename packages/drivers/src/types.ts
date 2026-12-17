export type PanelPower = 'on' | 'off' | 'standby' | 'warming' | 'cooling' | 'unknown';

export type PanelStatus = { power: PanelPower; input: string | null; temp_c: number | null; errors: string[] };

export type PanelProtocol = 'mdc' | 'pjlink' | 'nec' | 'lg';

export interface PanelDriver {
  readonly protocol: PanelProtocol;
  /** Throws DriverError when the panel is unreachable or does not answer in time. */
  status(): Promise<PanelStatus>;
  setPower(power: 'on' | 'off'): Promise<void>;
  /** `input` is a human name as in models.yaml, e.g. "DisplayPort 1", "HDMI1". */
  setInput(input: string): Promise<void>;
  close(): Promise<void>;
}

export type PanelConfig = {
  protocol: PanelProtocol;
  host: string;
  port?: number;
  mdc_id?: number | null;
  password?: string | null;
  timeout_ms?: number;
  inputs?: string[];
};

export const DEFAULT_TIMEOUT_MS = 3000;
