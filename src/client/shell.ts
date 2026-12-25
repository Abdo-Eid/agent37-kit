import { Agent37Error } from '../errors.js';

/**
 * Quote `value` so `sh` takes it literally, whatever characters it has: wrap
 * it in single quotes, and write each single quote inside as `'\''` (close,
 * an escaped quote, reopen). A NUL byte can't be passed to a shell at all.
 */
export function quote(value: string): string {
  if (typeof value === 'string' && !value.includes('\0')) return `'${value.split("'").join("'\\''")}'`;
  throw new Agent37Error('Only a string without NUL bytes can be quoted for the shell', 'INVALID_ARGUMENT');
}

/** Prefixes of the variables Agent37 puts in every instance's environment. */
export const PLATFORM_ENV_PREFIXES = ['AGENT37_', 'OPENCLAW_'] as const;

/** Shell that unsets every `AGENT37_*` and `OPENCLAW_*` variable in the current shell. */
export const STRIP_PLATFORM_ENV = `for v in $(env | sed -n 's/^\\(${
  PLATFORM_ENV_PREFIXES.map(p => `${p}[A-Za-z0-9_]*`).join('\\|')}\\)=.*/\\1/p'); do unset "$v"; done`;
