import { randomBytes } from 'node:crypto';

/** Sortable, unique IDs: `<prefix>-<time base36><random>`. */
export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).padStart(9, '0')}${randomBytes(6).toString('hex')}`;
}
export function token(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
export const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
export const addMs = (d: Date | string, ms: number) => new Date(new Date(d).getTime() + ms);
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
