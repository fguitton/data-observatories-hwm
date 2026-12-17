export type DriverErrorCode = 'unreachable' | 'timeout' | 'auth' | 'protocol' | 'nak' | 'unsupported';

export class DriverError extends Error {
  constructor(
    public code: DriverErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DriverError';
  }
}
