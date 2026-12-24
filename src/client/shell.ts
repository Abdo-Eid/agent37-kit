import { Agent37Error } from '../errors.js';

/** Quote `value` so `sh` takes it literally, whatever characters it has. */
export function quote(value: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Agent37Error('Expected a string without NUL bytes', 'INVALID_ARGUMENT');
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
