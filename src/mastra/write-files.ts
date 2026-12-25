// Mastra's `sandbox.writeFiles`: replace each file whole, with the mode Mastra
// asks for (0600 when it names none: Mastra leaves that default to the
// provider), and don't follow a symlink at the destination. That differs from
// Agent37Instance.writeFile (keeps an existing file's mode, follows links).
import { posix } from 'node:path';
import { SandboxError, validateSandboxFileMode, type SandboxFileInput } from '@mastra/core/workspace';
import { stageThenPublish, type Run } from '../client/files.js';
import { quote } from '../client/shell.js';

export function checkFile(file: SandboxFileInput): void {
  if (file.mode !== undefined) validateSandboxFileMode(file.mode);
  if (!file.path || file.path.endsWith('/') || ['.', '..'].includes(posix.basename(file.path))) {
    throw new SandboxError('Expected a file path', 'INVALID_ARGUMENT');
  }
  quote(file.path);
  if (typeof file.content !== 'string' && !Buffer.isBuffer(file.content)) {
    throw new SandboxError('File content must be a string or Buffer', 'INVALID_ARGUMENT');
  }
}

export async function upload(run: Run, dir: string, file: SandboxFileInput, signal?: AbortSignal) {
  const path = posix.resolve(dir, file.path);
  const bytes = typeof file.content === 'string' ? Buffer.from(file.content) : file.content;
  const mode = (file.mode ?? 0o600).toString(8);
  const result = await stageThenPublish(run, path, bytes, {
    publish: tmp => `chmod ${mode} -- ${tmp} && mv -fT -- ${tmp} ${quote(path)}`,
  }, signal);
  if (result.exit_code !== 0) throw new SandboxError(`Could not write ${path} (exit ${result.exit_code})`, 'WRITE_FAILED');
}
