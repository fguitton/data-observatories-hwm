import { DriverError } from './errors';
import { MdcDriver } from './mdc/driver';
import { PjlinkDriver } from './pjlink/driver';
import type { PanelConfig, PanelDriver } from './types';

export function createPanelDriver(cfg: PanelConfig): PanelDriver {
  switch (cfg.protocol) {
    case 'mdc':
      return new MdcDriver(cfg);
    case 'pjlink':
      return new PjlinkDriver(cfg);
    case 'nec':
    case 'lg':
      // Spec gap G3: no vendor protocol until the installed panel models are known.
      throw new DriverError('unsupported', 'driver pending Q28 (panel models)');
    default:
      throw new DriverError('unsupported', `unknown panel protocol "${(cfg as { protocol: string }).protocol}"`);
  }
}
