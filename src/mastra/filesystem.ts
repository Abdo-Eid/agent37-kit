import { posix } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  DirectoryNotEmptyError, DirectoryNotFoundError, FileExistsError, FileNotFoundError, IsDirectoryError,
  MastraFilesystem, NotDirectoryError, StaleFileError, UnsupportedGrepPatternError, getMimeType,
  type CopyOptions, type FileContent, type FileEntry, type FileStat, type FilesystemGrepOptions,
  type FilesystemGrepResult, type ListOptions, type ProviderStatus, type ReadOptions, type RemoveOptions,
  type WalkEntry, type WalkOptions, type WriteOptions,
} from '@mastra/core/workspace';
import type { Output } from '../client/api.js';
import { READ_EXIT, moveKeepingMode, readFile, resolveTarget, stageThenPublish, type Run } from '../client/files.js';
import { quote } from '../client/shell.js';
import { Agent37Error } from '../errors.js';

/** Exit codes the scripts use for outcomes that become typed errors; 20 and 21 are the base's read codes. */
const EXIT = { ...READ_EXIT, exists: 22, notDirectory: 23, notEmpty: 24, stale: 25, destIsDirectory: 26 } as const;

const DEFAULT_MAX_DEPTH = 100;

/** `find -printf` record: target type, own type, size, link target, relative path, NUL. */
const RECORD = '%Y\\t%y\\t%s\\t%l\\t%P\\0';

/** `[ -e ]` is false for a broken symlink, which still occupies the path. */
const present = (p: string) => `{ [ -e ${p} ] || [ -L ${p} ]; }`;

/** Modified time with milliseconds, following links like `fs.stat`. GNU coreutils. */
const mtimeOf = (p: string) => `stat -L -c %.3Y -- ${p}`;

function toDate(seconds: string): Date {
  const value = Number(seconds);
  return new Date(Number.isFinite(value) ? Math.round(value * 1000) : 0);
}

function matchesExtension(name: string, extension: ListOptions['extension']): boolean {
  if (!extension) return true;
  const ext = posix.extname(name);
  return (Array.isArray(extension) ? extension : [extension]).some(e => e === ext || e === ext.slice(1));
}

export interface Agent37FilesystemOptions {
  id: string;
  /** Runs one command in the instance, starting it first if needed. */
  run: Run;
  /** Absolute folder that relative paths resolve against. */
  basePath: string;
}

/**
 * The disk of an Agent37 instance as a Mastra `WorkspaceFilesystem`, so an
 * agent gets file tools (read, write, edit, list, grep) on the same files its
 * commands see.
 *
 * Every operation is one exec request (two or more only for files over about
 * 360 KiB), because `agent37-base` and templates built from your own images
 * have no file API. Writes land whole: the content is staged beside the target
 * and renamed over it, so an interrupted or concurrent write never leaves a
 * partial file. Absolute paths are sandbox paths; relative paths resolve
 * against `basePath`. Paths are not confined to `basePath`.
 *
 * Needs GNU coreutils and `find` in the image (Agent37's system templates have
 * them). Search uses ripgrep when the image has it, and otherwise lets Mastra
 * fall back to reading files one by one.
 */
export class Agent37Filesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'Agent37Filesystem';
  readonly provider = 'agent37';
  readonly basePath: string;
  status: ProviderStatus = 'ready';
  readonly #run: Run;

  constructor(options: Agent37FilesystemOptions) {
    super({ name: 'Agent37Filesystem' });
    this.id = options.id;
    this.basePath = options.basePath;
    this.#run = options.run;
  }

  /** The absolute sandbox path for `path`. */
  resolveAbsolutePath(path: string): string {
    return posix.resolve(this.basePath, path);
  }

  getInstructions(): string {
    return `Files are in a Linux sandbox. Absolute paths are sandbox paths, the same paths shell commands use; relative paths resolve against ${this.basePath}.`;
  }

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    let buffer: Buffer;
    try {
      buffer = await readFile(this.#run, this.resolveAbsolutePath(path));
    } catch (error) {
      // Mastra's tools look for its own error types.
      if (error instanceof Agent37Error && error.code === 'NOT_FOUND') throw new FileNotFoundError(path);
      if (error instanceof Agent37Error && error.code === 'IS_DIRECTORY') throw new IsDirectoryError(path);
      throw error;
    }
    return options?.encoding ? buffer.toString(options.encoding) : buffer;
  }

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const abs = this.resolveAbsolutePath(path);
    const p = quote(abs);
    const parent = quote(posix.dirname(abs));
    const guard = [
      options?.recursive === false
        ? `{ [ -e ${parent} ] || exit ${EXIT.notFound}; [ -d ${parent} ] || exit ${EXIT.notDirectory}; }` : '',
      `{ if [ -d ${p} ]; then exit ${EXIT.isDirectory}; fi; }`,
      options?.overwrite === false ? `{ if ${present(p)}; then exit ${EXIT.exists}; fi; }` : '',
    ].filter(Boolean).join(' && ');
    const expected = options?.expectedMtime ? (options.expectedMtime.getTime() / 1000).toFixed(3) : undefined;
    const publish = (tmp: string) => {
      // Write through a symlink to its target, like `fs.writeFile`.
      const steps = resolveTarget(p, EXIT.isDirectory);
      if (expected) {
        steps.push(`if [ -e "$t" ]; then m=$(${mtimeOf('"$t"')}); if [ "$m" != ${expected} ]; then printf %s "$m"; exit ${EXIT.stale}; fi; fi`);
      }
      if (options?.overwrite === false) {
        // link(2) fails when the destination exists: the atomic exclusivity check.
        steps.push(`chmod 644 -- ${tmp}`,
          `ln -- ${tmp} "$t" 2>/dev/null || { ${present('"$t"')} && exit ${EXIT.exists}; exit 1; }`,
          `rm -f -- ${tmp}`);
      } else {
        steps.push(...moveKeepingMode(tmp));
      }
      return `{ ${steps.join('\n')}\n}`;
    };
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const result = await stageThenPublish(this.#run, abs, bytes, {
      guard, createParent: options?.recursive !== false, publish,
    });
    this.#check('writeFile', path, result, {
      notFound: () => new DirectoryNotFoundError(posix.dirname(path)),
      notDirectory: () => new NotDirectoryError(posix.dirname(path)),
      isDirectory: () => new IsDirectoryError(path),
      exists: () => new FileExistsError(path),
      stale: () => new StaleFileError(path, options!.expectedMtime!, toDate(result.stdout.trim())),
    });
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    const abs = this.resolveAbsolutePath(path);
    const p = quote(abs);
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    // Only the new bytes cross the network; the append runs in the instance.
    const result = await stageThenPublish(this.#run, abs, bytes, {
      publish: tmp => `{ if [ -d ${p} ]; then rm -f -- ${tmp}; exit ${EXIT.isDirectory}; fi\ncat ${tmp} >> ${p}; s=$?; rm -f -- ${tmp}; exit $s\n}`,
    });
    this.#check('appendFile', path, result, { isDirectory: () => new IsDirectoryError(path) });
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const p = quote(this.resolveAbsolutePath(path));
    await this.#exec('deleteFile', path, [
      `${present(p)} || exit ${options?.force ? 0 : EXIT.notFound}`,
      `if [ -d ${p} ] && [ ! -L ${p} ]; then exit ${EXIT.isDirectory}; fi`,
      `rm -f -- ${p}`,
    ], { notFound: () => new FileNotFoundError(path), isDirectory: () => new IsDirectoryError(path) });
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const s = quote(this.resolveAbsolutePath(src));
    const destAbs = this.resolveAbsolutePath(dest);
    const d = quote(destAbs);
    const noClobber = options?.overwrite === false;
    const tmp = quote(posix.join(posix.dirname(destAbs), `.mastra-copy-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`));
    await this.#exec('copyFile', `${src} -> ${dest}`, [
      `[ -e ${s} ] || exit ${EXIT.notFound}`,
      `mkdir -p -- "$(dirname -- ${d})" || exit 1`,
      `if [ -d ${s} ]; then`,
      options?.recursive ? '  :' : `  exit ${EXIT.isDirectory}`,
      noClobber ? `  mkdir -- ${d} 2>/dev/null || exit ${EXIT.exists}` : `  mkdir -p -- ${d} || exit 1`,
      `  cp -R -P -- ${s}/. ${d}/ || exit 1`,
      '  exit 0',
      'fi',
      noClobber ? `${present(d)} && exit ${EXIT.exists}` : `if [ -d ${d} ]; then exit ${EXIT.destIsDirectory}; fi`,
      ...(noClobber
        ? [`cp -- ${s} ${tmp} || { rm -f -- ${tmp}; exit 1; }`,
          `ln -- ${tmp} ${d} 2>/dev/null || { rm -f -- ${tmp}; ${present(d)} && exit ${EXIT.exists}; exit 1; }`,
          `rm -f -- ${tmp}`]
        : [`cp -- ${s} ${d} || exit 1`]),
    ], {
      notFound: () => new FileNotFoundError(src),
      isDirectory: () => new IsDirectoryError(src),
      exists: () => new FileExistsError(dest),
      destIsDirectory: () => new IsDirectoryError(dest),
    });
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const s = quote(this.resolveAbsolutePath(src));
    const d = quote(this.resolveAbsolutePath(dest));
    await this.#exec('moveFile', `${src} -> ${dest}`, [
      `${present(s)} || exit ${EXIT.notFound}`,
      ...(options?.overwrite === false ? [`${present(d)} && exit ${EXIT.exists}`] : []),
      `mkdir -p -- "$(dirname -- ${d})" || exit 1`,
      options?.overwrite === false
        // A skipped `mv -n` leaves the source in place.
        ? `mv -n -- ${s} ${d} 2>/dev/null; if ${present(s)}; then ${present(d)} && exit ${EXIT.exists}; exit 1; fi`
        : `mv -fT -- ${s} ${d}`,
    ], { notFound: () => new FileNotFoundError(src), exists: () => new FileExistsError(dest) });
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const abs = this.resolveAbsolutePath(path);
    const p = quote(abs);
    const parent = quote(posix.dirname(abs));
    await this.#exec('mkdir', path, options?.recursive === false
      ? [`[ -e ${parent} ] || exit ${EXIT.notFound}`, `[ -d ${parent} ] || exit ${EXIT.notDirectory}`,
        `${present(p)} && exit ${EXIT.exists}`, `mkdir -- ${p}`]
      : [`if ${present(p)} && [ ! -d ${p} ]; then exit ${EXIT.exists}; fi`, `mkdir -p -- ${p}`], {
      notFound: () => new DirectoryNotFoundError(posix.dirname(path)),
      notDirectory: () => new NotDirectoryError(posix.dirname(path)),
      exists: () => new FileExistsError(path),
    });
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const p = quote(this.resolveAbsolutePath(path));
    await this.#exec('rmdir', path, [
      `${present(p)} || exit ${options?.force ? 0 : EXIT.notFound}`,
      `if [ ! -d ${p} ] || [ -L ${p} ]; then exit ${EXIT.notDirectory}; fi`,
      options?.recursive ? `rm -rf -- ${p}` : `rmdir -- ${p} 2>/dev/null || exit ${EXIT.notEmpty}`,
    ], {
      notFound: () => new DirectoryNotFoundError(path),
      notDirectory: () => new NotDirectoryError(path),
      notEmpty: () => new DirectoryNotEmptyError(path),
    });
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const depth = options?.recursive ? (options.maxDepth ?? DEFAULT_MAX_DEPTH) + 1 : 1;
    const entries: FileEntry[] = [];
    for (const { path: name, ...entry } of await this.#find('readdir', path, depth, '')) {
      if (entry.type === 'file' && !matchesExtension(name, options?.extension)) continue;
      entries.push({ ...entry, name });
    }
    return entries;
  }

  /**
   * The whole subtree in one request, for Mastra's `list_files`: hidden
   * entries, `.git` and `skipDirectoryNames` (e.g. `node_modules`) are pruned
   * inside the instance instead of listed and filtered afterwards.
   */
  async walk(path: string, options?: WalkOptions): Promise<WalkEntry[]> {
    const depth = options?.maxDepth !== undefined && Number.isFinite(options.maxDepth)
      ? Math.max(1, Math.floor(options.maxDepth)) : DEFAULT_MAX_DEPTH + 1;
    const prune: string[] = [];
    if (!options?.includeHidden) {
      // `.gitignore` files stay when asked, so Mastra can apply their rules.
      prune.push(options?.includeGitignoreFiles
        ? `\\( -name '.*' ! \\( -type f -name .gitignore \\) \\) -prune -o`
        : `-name '.*' -prune -o`);
    }
    // `.git` is listed but never entered.
    prune.push(`\\( -type d -name .git -printf '${RECORD}' -prune \\) -o`);
    const skip = (options?.skipDirectoryNames ?? []).filter(Boolean);
    if (skip.length) prune.push(`\\( -type d \\( ${skip.map(n => `-name ${quote(n)}`).join(' -o ')} \\) \\) -prune -o`);
    return (await this.#find('walk', path, depth, prune.join(' ')))
      .map(entry => ({ ...entry, name: posix.basename(entry.path) }));
  }

  /**
   * One `find` under `path`, gzipped so a large tree fits exec's 512 KB output
   * cap. Entries are relative to `path`; broken links and loops are left out.
   */
  async #find(operation: string, path: string, depth: number, prune: string): Promise<Array<Omit<WalkEntry, 'name'>>> {
    const p = quote(this.resolveAbsolutePath(path));
    const result = await this.#exec(operation, path, [
      `[ -e ${p} ] || exit ${EXIT.notFound}`,
      `[ -d ${p} ] || exit ${EXIT.notDirectory}`,
      `find ${p}/ -mindepth 1 -maxdepth ${depth} ${prune} -printf '${RECORD}' | gzip -c | base64 -w0`,
    ], { notFound: () => new DirectoryNotFoundError(path), notDirectory: () => new NotDirectoryError(path) });
    const listing = gunzipSync(Buffer.from(result.stdout, 'base64')).toString('utf8');
    const entries: Array<Omit<WalkEntry, 'name'>> = [];
    for (const record of listing.split('\0')) {
      if (!record) continue;
      // Target type, own type, size, link target, path.
      const [target, own, size, link, ...rest] = record.split('\t');
      const relative = rest.join('\t');
      if (!relative || target === 'N' || target === 'L') continue;
      const type = target === 'd' ? 'directory' : 'file';
      const isLink = own === 'l';
      entries.push({
        path: relative, type,
        ...(type === 'file' && !isLink && { size: Number(size) }),
        ...(isLink && { isSymlink: true, symlinkTarget: link }),
      });
    }
    return entries;
  }

  async exists(path: string): Promise<boolean> {
    const p = quote(this.resolveAbsolutePath(path));
    const result = await this.#run(`[ -e ${p} ]`);
    return result.exit_code === 0;
  }

  async stat(path: string): Promise<FileStat> {
    const abs = this.resolveAbsolutePath(path);
    const p = quote(abs);
    const result = await this.#exec('stat', path, [
      `[ -e ${p} ] || exit ${EXIT.notFound}`,
      `stat -L -c '%F|%s|%.3Y|%.3W' -- ${p}`,
    ], { notFound: () => new FileNotFoundError(path) });
    const [kind = '', size, modified = '0', born = '0'] = result.stdout.trim().split('|');
    const type = kind === 'directory' ? 'directory' : 'file';
    const modifiedAt = toDate(modified);
    const createdAt = Number(born) > 0 ? toDate(born) : modifiedAt;
    return {
      name: posix.basename(abs), path: abs, type,
      size: type === 'directory' ? 0 : Number(size),
      createdAt, modifiedAt,
      ...(type === 'file' && { mimeType: getMimeType(abs) }),
    };
  }

  /**
   * Search file contents in one command with ripgrep, honouring `.gitignore`
   * and skipping `node_modules` unless the search starts inside it. Without
   * ripgrep in the image this throws `UnsupportedGrepPatternError`, and Mastra
   * searches by reading files instead.
   */
  async grep(options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const root = this.resolveAbsolutePath(options.path);
    const insideNodeModules = root.split('/').includes('node_modules');
    const args = [
      'rg --json --no-require-git',
      options.includeHidden ? `--hidden -g ${quote('!.git/**')}` : '',
      insideNodeModules ? '' : `-g ${quote('!**/node_modules/**')}`,
      options.caseSensitive ? '-s' : '-i',
      options.maxCountPerFile !== undefined ? `-m ${Math.max(1, Math.floor(options.maxCountPerFile))}` : '',
      options.contextLines ? `-C ${Math.max(0, Math.floor(options.contextLines))}` : '',
      `-e ${quote(options.pattern)}`,
      '--', quote(root),
    ].filter(Boolean).join(' ');
    // rg exits 1 for no match and 2 for errors; 127 means it isn't installed.
    // Cap the output so a huge result can't hit exec's 512 KB limit; `sh` has
    // no PIPESTATUS, so rg's own status travels on stderr.
    const output = await this.#run(`{ ${args}; echo "rg-exit=$?" >&2; } | head -c 500000`);
    const status = /rg-exit=(\d+)/.exec(output.stderr);
    const result = { ...output, exit_code: status ? Number(status[1]) : output.exit_code };
    type FileHits = { matches: FilesystemGrepResult['matches']; lines: Map<number, string> };
    const files = new Map<string, FileHits>();
    for (const line of result.stdout.split('\n')) {
      let event: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string }; submatches?: Array<{ start: number }> } };
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'match' && event.type !== 'context') continue;
      const file = event.data?.path?.text;
      const number = event.data?.line_number;
      if (!file || !number) continue;
      const entry: FileHits = files.get(file) ?? { matches: [], lines: new Map() };
      files.set(file, entry);
      const text = (event.data?.lines?.text ?? '').replace(/\r?\n$/, '');
      entry.lines.set(number, text);
      if (event.type === 'match') {
        // ripgrep reports byte offsets; Mastra wants a UTF-16 index.
        const byte = event.data?.submatches?.[0]?.start ?? 0;
        const column = Buffer.from(text, 'utf8').subarray(0, byte).toString('utf8').length;
        entry.matches.push({ line: number, column, text });
      }
    }
    if (files.size === 0 && result.exit_code !== 0 && result.exit_code !== 1) {
      throw new UnsupportedGrepPatternError(options.pattern,
        result.exit_code === 127 ? 'ripgrep is not installed in the sandbox' : `rg exited ${result.exit_code}`);
    }
    const context = Math.max(0, Math.floor(options.contextLines ?? 0));
    const results: FilesystemGrepResult[] = [];
    let total = 0;
    for (const [file, { matches, lines }] of files) {
      if (!matches.length) continue;
      const kept = options.maxTotalMatches === undefined ? matches : matches.slice(0, options.maxTotalMatches - total);
      if (!kept.length) break;
      total += kept.length;
      results.push({
        path: posix.relative(root, file) || posix.basename(file),
        matches: kept.map(m => context === 0 ? m : {
          ...m,
          before: range(m.line - context, m.line - 1).map(n => lines.get(n)).filter((t): t is string => t !== undefined),
          after: range(m.line + 1, m.line + context).map(n => lines.get(n)).filter((t): t is string => t !== undefined),
        }),
      });
    }
    return results;
  }

  /** Run a script; map its known exit codes to typed errors; return its output on success. */
  async #exec(operation: string, subject: string, lines: string[],
    errors: Partial<Record<keyof typeof EXIT, () => Error>>): Promise<Output> {
    const result = await this.#run(lines.join('\n'));
    this.#check(operation, subject, result, errors);
    return result;
  }

  #check(operation: string, subject: string, result: Output,
    errors: Partial<Record<keyof typeof EXIT, () => Error>>): void {
    if (result.exit_code === 0) return;
    for (const [outcome, code] of Object.entries(EXIT)) {
      const toError = errors[outcome as keyof typeof EXIT];
      if (code === result.exit_code && toError) throw toError();
    }
    throw new Agent37Error(`${operation} ${subject} failed (exit ${result.exit_code}): ${result.stderr.trim().slice(0, 300)}`,
      /^(read|stat|list|exists|grep|walk)/i.test(operation) ? 'READ_FAILED' : 'WRITE_FAILED', { exitCode: result.exit_code });
  }
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let n = Math.max(1, from); n <= to; n++) out.push(n);
  return out;
}
