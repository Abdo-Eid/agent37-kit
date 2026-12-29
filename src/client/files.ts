// Files on an instance through exec alone, so they work on every image
// (Agent37's file API exists only on its agent images). See
// guides/files-without-a-file-api.md.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Agent37Error } from '../errors.js';
import { MAX_EXEC_BODY_BYTES, type Output } from './api.js';
import { EDIT_SCRIPT } from './edit-script.js';
import { quote } from './shell.js';

/** One exec, already bound to the instance and user. */
export type Run = (command: string, signal?: AbortSignal) => Promise<Output>;

/**
 * Raw bytes per upload request. Base64 makes it about 598 KiB, inside Agent37's
 * 1 MB request body. Exec takes the command as a request body, not as one
 * process argument, so the 128 KiB argument limit doesn't apply here.
 */
export const UPLOAD_CHUNK_BYTES = 448 * 1024;

/** Raw bytes per read: base64 makes it about 480 KiB, under exec's 512 KB stdout cap. */
export const READ_CHUNK_BYTES = 360 * 1024;

/** Exit codes the read script uses. */
export const READ_EXIT = { notFound: 20, isDirectory: 21 } as const;

export interface StageOptions {
  /** Shell checks run before anything is written, joined with `&&` (e.g. `{ [ -d dir ] || exit 23; }`). */
  guard?: string;
  /** `mkdir -p` the destination's folder first. Default `true`. */
  createParent?: boolean;
  /** Shell that moves the staged file (its quoted path is `tmp`) into place; runs with the last chunk. */
  publish: (tmp: string) => string;
}

/**
 * Write `bytes` to a hidden file beside `path`, one request per chunk, then
 * publish it with the last chunk. A failed chunk never replaces a good file,
 * and the staged file is removed on any failure. Returns the last command's
 * output, so a caller can map the publish step's exit codes.
 */
export async function stageThenPublish(run: Run, path: string, bytes: Buffer, options: StageOptions,
  signal?: AbortSignal): Promise<Output> {
  const parent = posix.dirname(path);
  const tmp = quote(posix.join(parent, `.agent37-${randomUUID()}`));
  const cleanup = () => run(`rm -f -- ${tmp}`, AbortSignal.timeout(5000)).catch(() => {});
  try {
    for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES).toString('base64');
      const last = offset + UPLOAD_CHUNK_BYTES >= bytes.length;
      const commands: string[] = [];
      if (!offset) {
        if (options.guard) commands.push(options.guard);
        if (options.createParent !== false) commands.push(`mkdir -p -- ${quote(parent)}`);
        commands.push(`(umask 077 && set -C && : > ${tmp})`);
      }
      if (chunk) commands.push(`printf %s '${chunk}' | base64 -d >> ${tmp}`);
      if (last) commands.push(options.publish(tmp));
      const result = await run(commands.join(' && '), signal);
      if (result.exit_code !== 0) {
        await cleanup();
        return result;
      }
      if (last) return result;
    }
  } catch (error) {
    await cleanup();
    if (signal?.aborted) throw new Agent37Error('File upload aborted', 'ABORTED', { reason: signal.reason });
    throw error;
  }
}

/**
 * Shell steps that set `t` to the file a write should replace: `p` itself, or
 * what it links to (like `fs.writeFile`), and exit `isDirectoryExit` when that
 * is a folder.
 */
export function resolveTarget(p: string, isDirectoryExit: number): string[] {
  return [
    `t=${p}; if [ -L "$t" ]; then t=$(readlink -f -- "$t"); fi`,
    `if [ -d "$t" ]; then exit ${isDirectoryExit}; fi`,
  ];
}

/** Shell steps that move the staged `tmp` over "$t", keeping an existing file's mode (a script stays executable). */
export function moveKeepingMode(tmp: string): string[] {
  return [
    `if [ -e "$t" ]; then chmod --reference="$t" -- ${tmp}; else chmod 644 -- ${tmp}; fi`,
    `mv -fT -- ${tmp} "$t"`,
  ];
}

const IS_DIRECTORY = READ_EXIT.isDirectory;

/**
 * Create or replace a whole file (any size), and its folders. Writes land
 * whole: a reader sees the old file or the new one, never half of one.
 * Through a symlink it replaces what the link points to, and an existing
 * file keeps its mode (a new one gets 644). Says whether the file is new:
 * for a model, "created" where it meant to change a file is a sign of a
 * mistyped path.
 */
export async function writeFile(run: Run, path: string, content: string | Buffer, signal?: AbortSignal): Promise<'created' | 'replaced'> {
  const p = quote(path);
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const result = await stageThenPublish(run, path, bytes, {
    guard: `{ if [ -d ${p} ]; then exit ${IS_DIRECTORY}; fi; }`,
    // `had` is asked just before the move: after it, the file always exists.
    publish: tmp => `{ ${[
      ...resolveTarget(p, IS_DIRECTORY),
      `had=created; if [ -e "$t" ]; then had=replaced; fi`,
      ...moveKeepingMode(tmp),
    ].join('\n')} && echo "$had"\n}`,
  }, signal);
  if (result.exit_code === IS_DIRECTORY) throw new Agent37Error(`${path} is a folder, not a file. Nothing was written.`, 'IS_DIRECTORY');
  if (result.exit_code !== 0) {
    throw new Agent37Error(`Could not write ${path}: ${result.stderr.trim().slice(0, 300) || `exit ${result.exit_code}`}`, 'WRITE_FAILED');
  }
  return result.stdout.trim() === 'replaced' ? 'replaced' : 'created';
}

/**
 * Read a whole file of any size: the first request sends its size and first
 * chunk, then one request per further chunk. Fails with `NOT_FOUND`,
 * `IS_DIRECTORY`, or `CHANGED` when the file changed size during the read.
 */
export async function readFile(run: Run, path: string, signal?: AbortSignal): Promise<Buffer> {
  const p = quote(path);
  const first = await run([
    `[ -e ${p} ] || exit ${READ_EXIT.notFound}`,
    `[ -d ${p} ] && exit ${READ_EXIT.isDirectory}`,
    // Checked here: in `head | base64` below, head's failure would be lost.
    `[ -r ${p} ] || { echo 'Permission denied' >&2; exit 1; }`,
    `size=$(stat -L -c %s -- ${p}) || exit 1`,
    `printf '%s\\n' "$size"`,
    `head -c ${READ_CHUNK_BYTES} -- ${p} | base64 -w0`,
  ].join('\n'), signal);
  if (first.exit_code === READ_EXIT.notFound) throw new Agent37Error(`${path} does not exist`, 'NOT_FOUND');
  if (first.exit_code === READ_EXIT.isDirectory) throw new Agent37Error(`${path} is a folder`, 'IS_DIRECTORY');
  if (first.exit_code !== 0) throw new Agent37Error(`Could not read ${path}: ${first.stderr.trim().slice(0, 300)}`, 'READ_FAILED');
  const newline = first.stdout.indexOf('\n');
  const size = Number(first.stdout.slice(0, newline));
  const parts = [Buffer.from(first.stdout.slice(newline + 1), 'base64')];
  let read = parts[0]!.length;
  for (let block = 1; read < size; block++) {
    const next = await run(`dd if=${p} bs=${READ_CHUNK_BYTES} skip=${block} count=1 iflag=fullblock status=none | base64 -w0`, signal);
    if (next.exit_code !== 0) throw new Agent37Error(`Could not read ${path}: ${next.stderr.trim().slice(0, 300)}`, 'READ_FAILED');
    const bytes = Buffer.from(next.stdout, 'base64');
    if (!bytes.length) break;
    parts.push(bytes);
    read += bytes.length;
  }
  if (read !== size) throw new Agent37Error(`${path} changed while it was read (${read} of ${size} bytes)`, 'CHANGED');
  return Buffer.concat(parts);
}

/** A file or folder as `listFiles` reports it. */
export interface FileListEntry {
  /** Relative to the folder that was listed. */
  path: string;
  type: 'file' | 'directory' | 'symlink';
  /** Bytes; 0 for folders. */
  size: number;
  /** Last change, epoch seconds with a fraction. */
  modifiedAt: number;
}

export interface ListFilesOptions {
  /** Folder names never entered, anywhere in the tree. Default `['node_modules', '.git']`. */
  skip?: string[];
  /** Also list names starting with a dot. Default false. */
  includeHidden?: boolean;
  /** Stop after this many entries (the result says when there were more). Default 5000. */
  max?: number;
  /** Folders only below this depth are left out. Default: no limit. */
  maxDepth?: number;
}

/**
 * The shell for one listing of `dir`, gzipped and base64 so a large tree fits
 * the 512 KB output cap. Parse with `parseFileList`.
 */
export function listFilesScript(dir: string, options: ListFilesOptions = {}): string {
  const { skip = ['node_modules', '.git'], includeHidden = false, max = 5000, maxDepth } = options;
  if (!Number.isInteger(max) || max < 1) throw new Agent37Error('max must be a positive integer', 'INVALID_ARGUMENT');
  const prune = [
    ...(includeHidden ? [] : [`-name '.?*'`]),
    ...skip.filter(Boolean).map(name => `-name ${quote(name)}`),
  ];
  const pruneExpr = prune.length ? `\\( ${prune.join(' -o ')} \\) -prune -o` : '';
  const depth = maxDepth !== undefined ? `-maxdepth ${Math.max(1, Math.floor(maxDepth))}` : '';
  return `cd ${quote(dir)} || exit ${READ_EXIT.notFound}
find . -mindepth 1 ${depth} ${pruneExpr} -printf '%y\\t%s\\t%T@\\t%P\\0' | head -z -n ${max + 1} | gzip -c | base64 -w0`;
}

export function parseFileList(stdout: string, max = 5000): { entries: FileListEntry[]; more: boolean } {
  if (!stdout.trim()) return { entries: [], more: false };
  const records = gunzipSync(Buffer.from(stdout, 'base64')).toString('utf8').split('\0').filter(Boolean);
  const entries = records.slice(0, max).map(record => {
    const [kind, size, modified, ...rest] = record.split('\t');
    const type: FileListEntry['type'] = kind === 'd' ? 'directory' : kind === 'l' ? 'symlink' : 'file';
    return { path: rest.join('\t'), type, size: type === 'directory' ? 0 : Number(size), modifiedAt: Number(modified) };
  });
  return { entries, more: records.length > max };
}

/** List a folder tree in one request. */
export async function listFiles(run: Run, dir: string, options: ListFilesOptions = {}, signal?: AbortSignal) {
  const result = await run(listFilesScript(dir, options), signal);
  if (result.exit_code === READ_EXIT.notFound) throw new Agent37Error(`${dir} does not exist`, 'NOT_FOUND');
  if (result.exit_code !== 0) throw new Agent37Error(`Could not list ${dir}: ${result.stderr.trim().slice(0, 300)}`, 'READ_FAILED');
  return parseFileList(result.stdout, options.max ?? 5000);
}

/**
 * Run several scripts in one exec, at the same time, and get each one's own
 * result: one round trip for a whole view (processes, files, a log) instead
 * of one per piece. Each part is a script from scripts.ts or any
 * shell. Every exec is about one round trip to Agent37, so this is the main
 * lever on how fast a UI loads (guides/showing-an-instance.md).
 */
export async function runTogether<K extends string>(run: Run, parts: Record<K, string>, signal?: AbortSignal): Promise<Record<K, Output>> {
  const names = Object.keys(parts) as K[];
  const scripts = names.map((name, i) => {
    const body = Buffer.from(parts[name], 'utf8').toString('base64');
    return `( printf %s '${body}' | base64 -d > "$T/${i}.sh"; sh "$T/${i}.sh" > "$T/${i}.out" 2> "$T/${i}.err"; echo $? > "$T/${i}.code" ) &`;
  });
  const report = names.map((_, i) =>
    `printf '%s\\t%s\\t%s\\n' "$(cat "$T/${i}.code")" "$(base64 -w0 < "$T/${i}.out")" "$(base64 -w0 < "$T/${i}.err")"`);
  const result = await run([`T=$(mktemp -d) || exit 1`, ...scripts, 'wait', ...report, 'rm -rf "$T"'].join('\n'), signal);
  if (result.exit_code !== 0) throw new Agent37Error(`Could not run the scripts: ${result.stderr.trim().slice(0, 300)}`, 'READ_FAILED');
  const lines = result.stdout.split('\n');
  const out = {} as Record<K, Output>;
  names.forEach((name, i) => {
    const [code = '1', stdout = '', stderr = ''] = (lines[i] ?? '').split('\t');
    out[name] = {
      exit_code: Number(code), stdout: Buffer.from(stdout, 'base64').toString('utf8'),
      stderr: Buffer.from(stderr, 'base64').toString('utf8'), truncated: result.truncated,
    };
  });
  return out;
}

/** One change to a file: find `oldText`, put `newText` in its place. */
export type TextEdit = { oldText: string; newText: string };

/**
 * Change pieces of a text file and leave the rest as it was, all or nothing:
 * if any `oldText` is missing or appears more than once, nothing is saved and
 * the error says how to fix the call. The work happens in the instance in one
 * request (edit-script.ts), so only the changes cross the network; together
 * they must fit one request (about 700 KB).
 */
export async function editFile(run: Run, path: string, edits: TextEdit[], signal?: AbortSignal): Promise<void> {
  if (!edits.length) throw new Agent37Error('No edits given.', 'INVALID_ARGUMENT');
  const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  // The changes go in on stdin, the script is what Node runs, the path is its argument.
  const command = `printf %s '${base64(JSON.stringify(edits))}' | base64 -d | ` +
    `node -e "$(printf %s '${base64(EDIT_SCRIPT)}' | base64 -d)" ${quote(path)}`;
  if (Buffer.byteLength(JSON.stringify({ command, name: randomUUID() })) > MAX_EXEC_BODY_BYTES) {
    throw new Agent37Error('These edits are too large for one request (about 700 KB). Split them, or write the whole file instead.', 'INVALID_ARGUMENT');
  }
  const result = await run(command, signal);
  if (result.exit_code !== 0) throw new Agent37Error(result.stderr.trim() || `Could not edit ${path} (exit ${result.exit_code}).`, 'EDIT_FAILED');
}
