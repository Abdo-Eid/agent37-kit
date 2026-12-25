import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Agent37Error } from '../errors.js';

const run = promisify(execFile);

/**
 * Pack a folder with a `Dockerfile` at its root into the gzipped tar a cloud
 * build takes, leaving out `.git` and `node_modules`. Uses the system's `tar`
 * (on Linux, macOS and Windows 10+).
 *
 * Everything else in the folder is uploaded, a stray `.env` included, and a
 * `COPY . .` bakes it into the image: keep build folders small and clean.
 * `.dockerignore` is not applied here.
 */
export async function packFolder(dir: string): Promise<Buffer> {
  if (!existsSync(join(dir, 'Dockerfile'))) throw new Agent37Error(`${dir} has no Dockerfile at its root`, 'INVALID_ARGUMENT');
  const { stdout } = await run('tar', ['-czf', '-', '--exclude=.git', '--exclude=node_modules', '-C', dir, '.'],
    { encoding: 'buffer', maxBuffer: 1024 ** 3 });
  return stdout;
}
