// One Agent37 instance and everything you do with it: commands, files,
// long-running processes, browser URLs, settings and lifecycle. No framework
// and no opinions about tools: call it from any agent framework, build your
// own tools on it (examples/tools is one way), or use Agent37Sandbox from
// mastra/ for Mastra's built-in tools.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Agent37Error } from './errors.js';
import {
  Agent37Api, checkTemplateRef, isPreviewPort, validateId,
  type Budget, type ExecOptions, type ExecUser, type InstanceChanges, type InstanceInfo, type Metrics, type Network, type Output,
  type PortUrl, type TemplateInfo,
} from './client/api.js';
import {
  DEFAULT_STATE_DIR, PROCESS_EXIT, STRIP_PLATFORM_ENV, ensureProcess, listProcesses, parseProcessList, processLogs, processStatus,
  restartProcess, startProcess, stopProcess, type ProcessEntry,
} from './client/background.js';
import {
  editFile, listFiles, readFile, runTogether, writeFile,
  type FileListEntry, type ListFilesOptions, type Run, type TextEdit,
} from './client/files.js';
import { quote } from './client/shell.js';
import { FILE_SERVER, FILE_SERVER_VERSION } from './client/file-server.js';
import {
  FILE_API_PORT, FileApiClient, claimScript, deriveFileSecret, isOutsideRoot, isUnavailable, type FileApiState,
} from './client/file-api.js';
import type { Readable } from 'node:stream';

export interface InstanceOptions {
  /** The instance ID, or a function that returns it once the instance runs (Agent37Sandbox passes its own). */
  id: string | (() => Promise<string>);
  /** Defaults to a client for AGENT37_API_KEY. */
  api?: Agent37Api;
  /** Relative paths and commands without `cwd` start here. Default `/home/node`. */
  workingDirectory?: string;
  /** Who runs commands and file writes. Default: the image's default user. */
  user?: ExecUser;
  /** Remove `AGENT37_*` and `OPENCLAW_*` from commands and processes. Hygiene, not a security boundary. */
  stripPlatformEnv?: boolean;
  /** Folder for process state, absolute or under the user's home. Default `.agent37-kit`. */
  stateDir?: string;
  /**
   * Which ports `url()` and `publicUrl()` may make links for (3737, 7681, 22022 and
   * 22023 never): a list, or a check that may ask the instance. Default: any
   * other port. On agent images, set it: they run a file browser on 8080 (and
   * some a dashboard) behind the edge with no login of their own.
   */
  allowPorts?: number[] | ((port: number) => boolean | Promise<boolean>);
  /** Where links are kept for reuse. Default: this object's memory. See {@link UrlStore}. */
  urlStore?: UrlStore;
  /**
   * Whole-file reads and writes and folder downloads over the kit's file
   * server on port 3737 instead of exec (DECISIONS.md, "The file API"):
   * - `off` (default): exec only.
   * - `baked`: the image runs the server (templates/builder); the kit only gives it its secret.
   * - `install`: `setupFileApi()` writes the server to the instance and starts it.
   * Exec stays the fallback whenever the server doesn't answer.
   */
  fileApi?: 'off' | 'baked' | 'install';
  /**
   * The file server's secret for an instance ID. Default: `deriveFileSecret`
   * with `AGENT37_KIT_FILE_MASTER`, so nothing is stored per instance.
   */
  fileSecret?: (instanceId: string) => string | Promise<string>;
  /** Tests only: the file server's address instead of `https://{id}-3737.agent37.app`. */
  fileApiUrl?: string;
}

export interface CreateInstanceOptions extends Omit<InstanceOptions, 'id' | 'api'> {
  /** Defaults to AGENT37_API_KEY. */
  apiKey?: string;
  /**
   * Sent as `Idempotency-Key`, so a retried create (after a timeout or a
   * crash) returns the instance the first try made instead of a second one.
   * Not a way to find the instance later: Agent37 keeps a key for 24 hours,
   * and the same key with other options is refused (`409
   * idempotency_key_reused`). Save `id()` and reconnect with
   * `new Agent37Instance({ id })`.
   */
  idempotencyKey?: string;
  /** System template or one of your workspace templates (`name` or `name@revision`). Default `agent37-base`. */
  template?: string;
  /** A label shown in the Agent37 dashboard. */
  name?: string;
  type?: 'default' | 'vm' | 'performance';
  /** `eu` and `ap-south` need `type: 'vm'` or `'performance'`. */
  region?: 'us' | 'eu' | 'ap-south';
  resources?: { cpu?: number; memory?: number; disk?: number };
  /** Default `true`, with Agent37's minimum idle timeout of 300 s: an idle instance costs only its disk. */
  autoSleep?: boolean;
  idleTimeoutSeconds?: number;
  /**
   * Delete the instance once it has stayed asleep or stopped this many
   * seconds (3600-31536000). With auto-sleep on, an abandoned project goes
   * away by itself. https://www.agent37.com/docs/agents-api/instance-auto-delete.md
   */
  autoDeleteSeconds?: number;
  metadata?: Record<string, string>;
  /** `'deny-all'`, or `{ allow: ['registry.npmjs.org', …] }` (up to 100 domains or IPv4 ranges). Default: the whole internet. */
  network?: Network;
  /** Whether a request to one of its URLs wakes a sleeping instance. Default true. */
  autoWake?: boolean;
  /**
   * What the instance may spend on Agent37's managed LLM and search, in
   * micros ($1 = 1,000,000). Default $0: leave it there unless the app being
   * built needs Agent37's model itself.
   */
  budget?: { monthlyCapMicros?: number; creditMicros?: number };
  /**
   * Environment of the instance itself, set at create. It replaces Agent37's
   * own variables in every process: `{ AGENT37_MANAGED_TOKEN: 'none', … }`
   * keeps the platform tokens out (guides/untrusted-code.md). A few names
   * are reserved and refused with 400; the tokens are not among them.
   */
  instanceEnv?: Record<string, string>;
  signal?: AbortSignal;
}

/** Settings `configure()` changes; send only what changes. */
export interface InstanceSettings {
  name?: string | null;
  /** Merged into the stored metadata; `null` clears it. */
  metadata?: Record<string, string> | null;
  /** Set (or with `null` unset) environment variables, effective on the next start, restart, update or resize of CPU or memory. */
  env?: Record<string, string | null>;
  autoSleep?: boolean;
  idleTimeoutSeconds?: number;
  autoWake?: boolean;
  /** Delete the instance once it has stayed asleep or stopped this long; `null` turns it off. */
  autoDeleteSeconds?: number | null;
  /** Applies within a minute, without a restart. */
  network?: Network;
}

/** A browser link to a port, and the same link with its secret hidden, safe to log or show a model. */
export type PortLink = { url: string; maskedUrl: string; expiresAt: number };

/**
 * Keeps links by key (`<instance>:<port>:<mode>`). A new embed link is a new
 * hostname, which reloads a framed app and resets its cookies, so a platform
 * with several server processes should share one store (a database row,
 * Redis). The links are secrets: store them like one. A `Map` works.
 */
export interface UrlStore {
  get(key: string): PortLink | undefined | Promise<PortLink | undefined>;
  set(key: string, link: PortLink): unknown;
}

export interface UrlOptions {
  /**
   * - `embed` (default): the secret is in the hostname, so the page and every
   *   request it makes carry it. Works inside an iframe on another site.
   * - `signed`: the secret becomes a `SameSite=Lax` cookie on first visit.
   *   Works in its own tab, not inside a cross-site iframe.
   */
  mode?: 'embed' | 'signed';
  /** Lifetime in seconds, 60-604800. Default 3600. A link is reused until half its life is gone. */
  ttlSeconds?: number;
}

export type ProcessStatus =
  | { known: false }
  | { known: true; running: boolean; port: number | null; startedAt: number };

export interface StartOptions {
  /** Absolute folder, or relative to the working directory. Default: the working directory. */
  cwd?: string;
  /** Wait until this port answers on the instance's address (up to a minute). */
  port?: number;
  /** Start it again after the instance restarts (Agent37's boot hook). Default false. */
  restartOnBoot?: boolean;
}

/** Hide a link's secret: the hostname part of an embed link, or the token of a signed one. */
export function maskSecret(url: string): string {
  if (url.includes('a37_token=')) return url.replace(/a37_token=[^&#]+/, 'a37_token=••••••••');
  // https://{instance}-{port}-{secret}.agent37.app/…: everything between the port and the domain.
  const masked = url.replace(/^(https:\/\/[a-z0-9]{10}-\d{1,5}-)[^.\/]+(\.agent37\.app)/, '$1••••••••$2');
  // If Agent37 ever changes the shape, show nothing rather than the secret.
  return masked === url ? '(hidden)' : masked;
}

/** Files written at once by `writeFiles`: each exec is a round trip, and an instance runs up to 48 commands at once. */
export const WRITE_CONCURRENCY = 6;

/** The process name `fileApi: 'install'` runs the file server under. */
export const FILE_SERVER_PROCESS = 'agent37-files';

/** Throws unless `path` is an absolute Linux path. */
export function checkWorkingDirectory(path: string): void {
  if (typeof path !== 'string' || !posix.isAbsolute(path) || path.includes('\0')) {
    throw new Agent37Error('workingDirectory must be an absolute Linux path', 'INVALID_ARGUMENT');
  }
}

/** Run `work` on each item, `limit` at a time; the first failure stops new work and is thrown. */
export async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await work(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** The file server's secret for an instance ID, from `fileSecret` or AGENT37_KIT_FILE_MASTER. Throws if there is neither. */
function fileSecretSource(options: Pick<InstanceOptions, 'fileApi' | 'fileSecret'>): InstanceOptions['fileSecret'] {
  if ((options.fileApi ?? 'off') === 'off') return undefined;
  const master = process.env.AGENT37_KIT_FILE_MASTER;
  if (!options.fileSecret && !master) {
    throw new Agent37Error('fileApi needs fileSecret, or AGENT37_KIT_FILE_MASTER in the environment', 'INVALID_ARGUMENT');
  }
  return options.fileSecret ?? (instanceId => deriveFileSecret(master!, instanceId));
}

/** The create options `instanceCreateBody` turns into Agent37's request body. */
export interface CreateBodyOptions {
  template?: string;
  name?: string;
  type?: CreateInstanceOptions['type'];
  region?: CreateInstanceOptions['region'];
  resources?: CreateInstanceOptions['resources'];
  metadata?: Record<string, string>;
  network?: Network;
  env?: Record<string, string>;
  autoSleep?: boolean;
  idleTimeoutSeconds?: number;
  autoWake?: boolean;
  autoDeleteSeconds?: number;
  budget?: CreateInstanceOptions['budget'];
}

/**
 * The body of `POST /v1/instances`. Auto-sleep is on by default with
 * Agent37's minimum idle timeout, 300 s (Agent37's own default is 900).
 * https://www.agent37.com/docs/agents-api/instances/create.md
 */
export function instanceCreateBody(options: CreateBodyOptions): object {
  const template = options.template ?? 'agent37-base';
  checkTemplateRef(template);
  const autoSleep = options.autoSleep ?? true;
  return {
    template, name: options.name, type: options.type, region: options.region,
    resources: options.resources && { ...options.resources }, metadata: options.metadata && { ...options.metadata },
    network: options.network, env: options.env && { ...options.env },
    auto_sleep: autoSleep, idle_timeout_seconds: options.idleTimeoutSeconds ?? (autoSleep ? 300 : undefined),
    auto_wake: options.autoWake, auto_delete_seconds: options.autoDeleteSeconds,
    ...(options.budget && { budget: {
      monthly_cap_micros: options.budget.monthlyCapMicros, credit_micros: options.budget.creditMicros,
    } }),
  };
}

/** `work`'s result, or the abort of `signal` if that comes first (`work` itself goes on). */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Run `step`; if it fails, say which instance (created and billed) it failed for. */
async function whileNamingInstance(instanceId: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Agent37Error(`Instance ${instanceId} was created but did not get ready: ${reason}`, 'START_FAILED', { instanceId });
  }
}

export class Agent37Instance {
  readonly workingDirectory: string;
  readonly api: Agent37Api;
  readonly #id: () => Promise<string>;
  readonly #user: ExecUser;
  readonly #stripEnv: boolean;
  readonly #stateDir: string;
  readonly #allowPorts: InstanceOptions['allowPorts'];
  readonly #urlStore: UrlStore;
  readonly #minting = new Map<string, Promise<PortLink>>();
  /** Per process name: the last job queued, and the last ensure if nothing was queued after it. */
  readonly #lanes = new Map<string, { tail: Promise<unknown>; lastEnsure?: Promise<unknown> }>();
  readonly #fileApiMode: 'off' | 'baked' | 'install';
  readonly #fileApiUrl?: string;
  #fileSecret?: (instanceId: string) => string | Promise<string>;
  #probing?: Promise<FileApiState>;
  /** What the last look at port 3737 found, and when (ms). Rechecked a minute after "absent". */
  #fileState: { state: FileApiState; at: number } | undefined;
  #fileClient?: Promise<FileApiClient>;

  /**
   * Create an instance, wait until it runs, and make `workingDirectory` if it
   * was given. If waiting fails, the error's `details.instanceId` says which
   * instance to delete or retry: it exists and is billed.
   * https://www.agent37.com/docs/agents-api/instances/create.md
   */
  static async create(options: CreateInstanceOptions = {}): Promise<Agent37Instance> {
    const api = new Agent37Api(options.apiKey ?? process.env.AGENT37_API_KEY);
    // Every option is checked before the instance exists: after the create, it is billed.
    checkWorkingDirectory(options.workingDirectory ?? '/home/node');
    fileSecretSource(options);
    const created = await api.instance({
      key: options.idempotencyKey ?? randomUUID(),
      body: instanceCreateBody({ ...options, env: options.instanceEnv }),
    });
    const instance = new Agent37Instance({ ...options, api, id: created.id });
    await whileNamingInstance(created.id, async () => {
      await api.waitUntilRunning(created.id, created.status, options.signal);
      if (options.workingDirectory) await instance.exec(`mkdir -p -- ${quote(options.workingDirectory)}`, { cwd: '/' });
    });
    // A file server that doesn't come up leaves exec in charge; fileApiStatus() says what answers on its port.
    if ((options.fileApi ?? 'off') !== 'off') await instance.setupFileApi(options.signal).catch(() => undefined);
    return instance;
  }

  constructor(options: InstanceOptions) {
    const { id, workingDirectory = '/home/node' } = options;
    checkWorkingDirectory(workingDirectory);
    if (typeof id === 'string') validateId(id);
    this.api = options.api ?? new Agent37Api(process.env.AGENT37_API_KEY);
    this.#id = typeof id === 'string' ? async () => id : id;
    this.workingDirectory = workingDirectory;
    this.#user = options.user ?? 'default';
    this.#stripEnv = options.stripPlatformEnv ?? false;
    this.#stateDir = options.stateDir ?? DEFAULT_STATE_DIR;
    this.#allowPorts = options.allowPorts;
    this.#urlStore = options.urlStore ?? new Map<string, PortLink>();
    this.#fileApiMode = options.fileApi ?? 'off';
    this.#fileApiUrl = options.fileApiUrl;
    this.#fileSecret = fileSecretSource(options);
  }

  /** The instance ID. */
  id(): Promise<string> {
    return this.#id();
  }

  // ---- commands ----

  /** One exec as the configured user. A sleeping or stopped instance is woken or started first. */
  async #exec(command: string, options: ExecOptions = {}): Promise<Output> {
    return this.api.exec(await this.#id(), command, { ...options, user: this.#user });
  }

  readonly #run: Run = (command, signal) => this.#exec(command, { signal });

  /**
   * Run a shell command (`sh -c`) in the working directory or `cwd`, and wait
   * for it. A failing command is a normal result. Output Agent37 cut at 512 KB
   * comes back with `truncated: true`.
   *
   * Without `timeoutSeconds` the wait is open-ended: Agent37 answers after 15
   * minutes at most, and the client resends under the same name, up to about
   * an hour. With it, the command (and everything it started) is killed after
   * that long and the exit code is 124. Aborting `signal` stops the wait, not
   * the command.
   */
  exec(command: string, options: { cwd?: string; timeoutSeconds?: number; signal?: AbortSignal } = {}): Promise<Output> {
    const cwd = this.resolve(options.cwd ?? '.');
    const { timeoutSeconds } = options;
    if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600)) {
      throw new Agent37Error('timeoutSeconds must be an integer from 1 to 3600', 'INVALID_ARGUMENT');
    }
    // `cd` on its own line: in `cd X && a & b`, `b` would run outside X.
    // With a timeout the command goes into a file first: as an argument
    // (`timeout sh -c '<command>'`) Linux would refuse one over 128 KB.
    // printf is built into sh, so writing the file has no such limit.
    const lines = [
      ...(this.#stripEnv ? [STRIP_PLATFORM_ENV] : []),
      `cd ${quote(cwd)} || exit 1`,
      ...(timeoutSeconds
        ? [
          'F=$(mktemp) || exit 1',
          `printf '%s\\n' ${quote(command)} > "$F"`,
          `timeout -k 5 ${timeoutSeconds} sh "$F"; C=$?; rm -f "$F"; exit $C`,
        ]
        : [command]),
    ];
    return this.#exec(lines.join('\n'), { signal: options.signal, allowTruncated: true });
  }

  /** An absolute path for `path`, relative to the working directory. */
  resolve(path: string): string {
    if (typeof path !== 'string' || !path || path.includes('\0')) throw new Agent37Error('Expected a path', 'INVALID_ARGUMENT');
    return posix.resolve(this.workingDirectory, path);
  }

  // ---- files ----

  /**
   * Create or replace a whole file of any size, and its folders. It lands
   * whole: readers see the old file or the new one. Through a symlink it
   * replaces the target; an existing file keeps its mode.
   */
  async writeFile(path: string, content: string | Buffer, signal?: AbortSignal): Promise<void> {
    const target = this.resolve(path);
    const http = await this.#httpFiles(signal);
    if (http) {
      try {
        await http.write(target, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), signal);
        return;
      } catch (error) {
        this.#httpFailed(error);
      }
    }
    return writeFile(this.#run, target, content, signal);
  }

  /**
   * Read a whole file of any size, text or binary: a `Buffer`, or a string
   * with `encoding`. Over exec, large files come in 360 KiB pieces, because exec
   * output is capped at 512 KB. A missing file throws an `Agent37Error` with code `NOT_FOUND`.
   */
  readFile(path: string, signal?: AbortSignal): Promise<Buffer>;
  readFile(path: string, encoding: BufferEncoding, signal?: AbortSignal): Promise<string>;
  async readFile(path: string, encodingOrSignal?: BufferEncoding | AbortSignal, maybeSignal?: AbortSignal): Promise<Buffer | string> {
    const encoding = typeof encodingOrSignal === 'string' ? encodingOrSignal : undefined;
    const signal = typeof encodingOrSignal === 'string' ? maybeSignal : encodingOrSignal;
    const target = this.resolve(path);
    let buffer: Buffer | undefined;
    const http = await this.#httpFiles(signal);
    if (http) {
      try {
        buffer = await http.read(target, signal);
      } catch (error) {
        this.#httpFailed(error);
      }
    }
    buffer ??= await readFile(this.#run, target, signal);
    return encoding ? buffer.toString(encoding) : buffer;
  }

  /**
   * A whole folder as a `.tar.gz` stream, unpacking to one folder named after
   * it. Leaves out `node_modules` and `.git` unless `skip` says otherwise, and
   * the kit's own state. Streams from the file server when it runs; over exec
   * the archive is built on the instance and read back in pieces (slower, and
   * held in memory).
   */
  async downloadFolder(dir = '.', options: { skip?: string[]; includeHidden?: boolean; signal?: AbortSignal } = {}): Promise<Readable> {
    const target = this.resolve(dir);
    const http = await this.#httpFiles(options.signal);
    if (http) {
      try {
        return await http.archive(target, options);
      } catch (error) {
        this.#httpFailed(error);
      }
    }
    // The same leave-outs as the file server's archive route.
    const skip = options.skip ?? ['node_modules', '.git'];
    const excludes = ['.agent37', '.agent37-*', ...skip, ...(options.includeHidden === false ? ['.[!.]*'] : [])]
      .map(name => `--exclude=${quote(name)}`).join(' ');
    const name = `${randomUUID()}.tar.gz`;
    const { signal } = options;
    // Built in the home folder (not /tmp, which lives in memory), and printed with its full path.
    const built = await this.#run(`D="$HOME/.cache/agent37-kit"; mkdir -p "$D" && cd ${quote(posix.dirname(target))} && ` +
      `{ tar -czf "$D/${name}" ${excludes} -- ${quote(posix.basename(target) || '.')}; c=$?; ` +
      `[ $c -le 1 ] || { rm -f "$D/${name}"; exit $c; }; } && printf %s "$D/${name}"`, signal);
    if (built.exit_code !== 0) throw new Agent37Error(`Could not pack ${target}: ${built.stderr.trim().slice(0, 300)}`, 'READ_FAILED');
    const archive = built.stdout;
    try {
      const { Readable } = await import('node:stream');
      return Readable.from([await readFile(this.#run, archive, signal)]);
    } finally {
      await this.#run(`rm -f -- ${quote(archive)}`).catch(() => undefined);
    }
  }

  // ---- the file server (DECISIONS.md, "The file API") ----

  #client(): Promise<FileApiClient> {
    return this.#fileClient ??= this.#id().then(id =>
      new FileApiClient(this.api, id, async instanceId => this.#fileSecret!(instanceId), this.#fileApiUrl));
  }

  /**
   * After a file API call failed: return to use exec for this one, or throw a
   * real failure. A path outside the server's root goes through exec and
   * leaves the server in use; an unavailable server is set aside for a minute.
   */
  #httpFailed(error: unknown): void {
    if (isOutsideRoot(error)) return;
    if (!isUnavailable(error)) throw error;
    this.#fileState = { state: { state: 'absent' }, at: Date.now() };
  }

  /** The file client when the server answered as ours with our secret, else null (use exec). One look per minute at most. */
  async #httpFiles(signal?: AbortSignal): Promise<FileApiClient | null> {
    if (this.#fileApiMode === 'off' || this.#user === 'root') return null;
    const known = this.#fileState;
    if (known?.state.state === 'ready') return this.#client();
    if (known?.state.state === 'gateway') return null;
    if (known && Date.now() - known.at < 60_000) return null;
    // One look shared by every call that needs it (writeFiles starts six at once). It runs without
    // any one caller's signal, so a cancelled call doesn't record the server as absent; each
    // caller still stops waiting on its own signal.
    this.#probing ??= this.#client()
      .then(client => client.probe())
      .catch((): FileApiState => ({ state: 'absent' }))
      .then(state => { this.#fileState = { state, at: Date.now() }; return state; })
      .finally(() => { this.#probing = undefined; });
    const state = await untilAborted(this.#probing, signal);
    return state.state === 'ready' ? this.#client() : null;
  }

  /**
   * Make the file server usable: with `fileApi: 'install'`, write it to
   * `~/.agent37-kit/` and start it (once, and again when the kit has a newer
   * version); then give it this instance's secret over HTTPS. The secret never
   * goes through exec, whose text another Linux user can read in /proc while
   * it runs. `create()` and `fork()` call this when `fileApi` is on; call it
   * yourself for an instance made before. Returns what answers on 3737.
   *
   * The secret goes in in two halves: one exec writes its sha256 to a file in
   * the default user's private folder, then the secret is sent over HTTPS and
   * the server takes it only if it matches. A fork (which starts with its
   * parent's secret) and a new master go the same way.
   */
  async setupFileApi(signal?: AbortSignal): Promise<FileApiState> {
    if (this.#fileApiMode === 'off') throw new Agent37Error('fileApi is off for this instance object', 'INVALID_ARGUMENT');
    // The server must run as the default user, the one whose files it serves and whose folder holds its secret.
    if (this.#user === 'root') throw new Agent37Error('The file API needs the default user, not root', 'INVALID_ARGUMENT');
    const client = await this.#client();
    let state = await client.probe(signal);
    const outdated = (state.state === 'ready' || state.state === 'not_ready') && state.version !== FILE_SERVER_VERSION;
    if (this.#fileApiMode === 'install' && (state.state === 'absent' || outdated)) {
      await this.#installFileServer();
      state = await client.probe(signal);
    }
    if (state.state === 'not_ready') {
      // The hash of the secret goes in by exec (only the default user can write there), the secret over HTTPS.
      const claimed = await this.#run(claimScript(await this.#fileSecret!(await this.#id())), signal);
      if (claimed.exit_code !== 0) throw new Agent37Error(claimed.stderr.trim() || 'Could not claim the file secret', 'WRITE_FAILED');
      await client.provision(signal);
      state = await client.probe(signal);
    }
    this.#fileState = { state, at: Date.now() };
    return state;
  }

  /** What answers on port 3737 now: our server ready, ours without the secret, Agent37's gateway, or nothing. */
  async fileApiStatus(signal?: AbortSignal): Promise<FileApiState> {
    const state = await (await this.#client()).probe(signal);
    this.#fileState = { state, at: Date.now() };
    return state;
  }

  async #installFileServer(): Promise<void> {
    const write = await this.#run([
      `node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>18||(a===18&&b>=15)?0:40)' ` +
        `|| { echo "The file server needs Node 18.15 or newer." >&2; exit 40; }`,
      'D="$HOME/.agent37-kit"; mkdir -p "$D" && chmod 700 "$D"',
      `printf %s '${Buffer.from(FILE_SERVER, 'utf8').toString('base64')}' | base64 -d > "$D/file-server.cjs.new"`,
      'mv -f "$D/file-server.cjs.new" "$D/file-server.cjs"',
    ].join('\n'));
    if (write.exit_code !== 0) throw new Agent37Error(write.stderr.trim() || 'Could not write the file server', 'PROCESS_FAILED');
    // Again after a crash; every 30 s while the port is taken (3); never for bad settings (2) or an old Node (4).
    await this.startProcess(FILE_SERVER_PROCESS,
      'while :; do node "$HOME/.agent37-kit/file-server.cjs"; c=$?; case $c in 2|4) exit $c ;; 3) sleep 30 ;; *) sleep 1 ;; esac; done',
      { cwd: '/', port: FILE_API_PORT, restartOnBoot: true });
  }

  /**
   * A whole folder tree in one exec: path (relative to `dir`), type, size and
   * last change of each entry. Skips `node_modules`, `.git` and hidden names
   * unless told otherwise; `more` says the list was cut at `max`.
   */
  listFiles(dir = '.', options: ListFilesOptions = {}, signal?: AbortSignal): Promise<{ entries: FileListEntry[]; more: boolean }> {
    return listFiles(this.#run, this.resolve(dir), options, signal);
  }

  /**
   * Run several scripts in one exec, at the same time, each with its own
   * result: one round trip for a whole view. Build the parts with
   * scripts.ts or plain shell, and parse them with its parsers.
   *
   * ```ts
   * const { processes, files } = await box.runTogether({
   *   processes: listProcessesScript(), files: listFilesScript('/home/node/app'),
   * });
   * ```
   */
  runTogether<K extends string>(parts: Record<K, string>, signal?: AbortSignal): Promise<Record<K, Output>> {
    return runTogether(this.#run, parts, signal);
  }

  /** Write many files, six at a time. Each exec is a round trip, so this is several times faster than one by one. */
  async writeFiles(files: Array<{ path: string; content: string | Buffer }>, signal?: AbortSignal): Promise<void> {
    const resolved = files.map(f => ({ path: this.resolve(f.path), content: f.content }));
    await eachLimited(resolved, WRITE_CONCURRENCY, file => this.writeFile(file.path, file.content, signal));
  }

  /**
   * Replace pieces of a text file in place, all or nothing, in one request:
   * only the edits cross the network. Fails (nothing saved) when an `oldText`
   * is missing, appears more than once, or overlaps another; the message says
   * how to fix the call.
   */
  editFile(path: string, edits: TextEdit[], signal?: AbortSignal): Promise<void> {
    return editFile(this.#run, this.resolve(path), edits, signal);
  }

  // ---- processes ----

  /**
   * Start a long-running command under `name`, replacing the one with that
   * name. It outlives the request. With `port`, resolves once the port answers
   * on the instance's address. Returns the log's last lines.
   */
  startProcess(name: string, command: string, options: StartOptions = {}): Promise<string> {
    const script = startProcess(name, command, {
      cwd: this.resolve(options.cwd ?? '.'), port: options.port, restartOnBoot: options.restartOnBoot,
      stripPlatformEnv: this.#stripEnv,
    }, this.#stateDir);
    return this.#inLane(name, 'other', () => this.#processScript(name, script, 'did not start'));
  }

  /**
   * Stop a process and start it again with the command, port and boot
   * setting it was started with, waiting for its port like `startProcess`.
   * Fails with `NOT_FOUND` for a name nothing was started under. Returns the
   * log's last lines.
   */
  restartProcess(name: string): Promise<string> {
    return this.#inLane(name, 'other', () => this.#processScript(name, restartProcess(name, this.#stateDir), 'did not restart'));
  }

  /** Stop a process and forget it, so neither the boot hook nor `ensureProcess` starts it again. */
  async stopProcess(name: string): Promise<void> {
    await this.#inLane(name, 'other', () => this.#processScript(name, stopProcess(name, this.#stateDir), 'could not be stopped'));
  }

  /** Whether a process is known (was started and not stopped), whether it runs, its port and when it started (epoch seconds). */
  async processStatus(name: string): Promise<ProcessStatus> {
    return JSON.parse(await this.#processScript(name, processStatus(name, this.#stateDir), 'has no readable status')) as ProcessStatus;
  }

  /** Run one process script; its known failures become error codes. */
  async #processScript(name: string, script: string, failure: string): Promise<string> {
    const out = await this.#run(script);
    if (out.exit_code === 0) return out.stdout.trim();
    const reason = out.stderr.trim() || `${name} ${failure}.`;
    if (out.exit_code === PROCESS_EXIT.unknown) throw new Agent37Error(reason, 'NOT_FOUND', { process: name });
    if (out.exit_code === PROCESS_EXIT.portTaken) throw new Agent37Error(reason, 'PORT_IN_USE', { process: name });
    throw new Agent37Error(reason, 'PROCESS_FAILED', { process: name, exitCode: out.exit_code });
  }

  /**
   * Run process jobs for one name one after another, so an ensure waits for
   * a start still on its way instead of finding nothing. Ensures queued back
   * to back share one run.
   */
  #inLane<T>(name: string, kind: 'ensure' | 'other', job: () => Promise<T>): Promise<T> {
    const lane = this.#lanes.get(name) ?? { tail: Promise.resolve() as Promise<unknown> };
    if (kind === 'ensure' && lane.lastEnsure) return lane.lastEnsure as Promise<T>;
    const run = lane.tail.catch(() => undefined).then(job);
    lane.tail = run;
    lane.lastEnsure = kind === 'ensure' ? run : undefined;
    this.#lanes.set(name, lane);
    const settle = () => {
      if (lane.tail === run) this.#lanes.delete(name);
      else if (lane.lastEnsure === run) lane.lastEnsure = undefined;
    };
    run.then(settle, settle);
    return run;
  }

  /**
   * Every known process in one quick exec: whether it is alive (by process ID
   * and start time, not by asking its port, so a hung server can't slow this
   * down), its port, when it started and its command.
   */
  async listProcesses(): Promise<ProcessEntry[]> {
    const out = await this.#run(listProcesses(this.#stateDir));
    if (out.exit_code !== 0) throw new Agent37Error(out.stderr.trim() || 'Could not list processes.', 'READ_FAILED');
    return parseProcessList(out.stdout);
  }

  /** The last `lines` lines a process printed. */
  async processLogs(name: string, lines = 100): Promise<string> {
    return (await this.#run(processLogs(name, lines, this.#stateDir))).stdout;
  }

  /**
   * Make sure a process started before still runs, starting it again with its
   * saved command if not (and waiting for its port). It waits for a start,
   * restart or stop of the same name sent through this object, and two calls
   * at once share one run. Fails with `NOT_FOUND` for a name nothing was
   * started under, and `PORT_IN_USE` when another program answers its port.
   */
  ensureProcess(name: string): Promise<string> {
    return this.#inLane(name, 'ensure', () => this.#processScript(name, ensureProcess(name, this.#stateDir), 'did not start'));
  }

  // ---- browser URLs ----

  /**
   * A private browser link to a port. Anyone holding it gets in until it
   * expires, and it can't be revoked earlier: keep it out of logs and away
   * from models (`maskedUrl` is safe). Refuses 3737, 7681, 22022, 22023 and ports
   * `allowPorts` doesn't allow. A link is reused until half its life is gone.
   * A request to it wakes a sleeping instance.
   */
  async url(port: number, options: UrlOptions = {}): Promise<PortLink> {
    const { mode = 'embed', ttlSeconds = 3600 } = options;
    await this.#checkPort(port);
    const id = await this.#id();
    const key = `${id}:${port}:${mode}`;
    const now = Date.now();
    const known = await this.#urlStore.get(key);
    // Reuse a link with more than half the asked lifetime left, and none longer than asked.
    if (known && known.expiresAt - now > (ttlSeconds * 1000) / 2 && known.expiresAt - now <= ttlSeconds * 1000 + 60_000) {
      return known;
    }
    // Two calls at once share one new link: two would be two hostnames, and a framed app reloads between them.
    const pending = this.#minting.get(key);
    if (pending) return pending;
    const minted = this.api.signedUrl(id, port, ttlSeconds, mode === 'embed').then(async (link: PortUrl) => {
      const result = {
        url: link.url, maskedUrl: maskSecret(link.url),
        expiresAt: link.expiresAt?.getTime() ?? Date.now() + ttlSeconds * 1000,
      };
      await this.#urlStore.set(key, result);
      return result;
    }).finally(() => this.#minting.delete(key));
    this.#minting.set(key, minted);
    return minted;
  }

  /** An unauthenticated URL anyone can open, for as long as the port stays public. */
  async publicUrl(port: number, prefix?: string): Promise<string> {
    await this.#checkPort(port);
    return (await this.api.publicPort(await this.#id(), port, prefix)).url;
  }

  async #checkPort(port: number): Promise<void> {
    const allow = this.#allowPorts;
    const allowed = isPreviewPort(port) && (!allow || (Array.isArray(allow) ? allow.includes(port) : await allow(port)));
    if (!allowed) throw new Agent37Error(`Port ${port} is not allowed for links`, 'INVALID_ARGUMENT');
  }

  // ---- state and settings ----

  /**
   * Everything Agent37 knows about the instance: status, template revision,
   * size, settings, public ports. Reading it doesn't wake a sleeping instance
   * and doesn't count as activity (measured), so a UI can ask before deciding
   * whether to run anything. `signal` cancels the wait (as on every read here).
   */
  async info(signal?: AbortSignal): Promise<InstanceInfo> {
    return this.api.get(await this.#id(), signal);
  }

  /**
   * CPU, memory and disk use over the last `hours`, sampled about once a
   * minute on the host, with the limits. Doesn't wake the instance. Empty for
   * the first couple of minutes of a new instance.
   */
  async metrics(hours = 1, signal?: AbortSignal): Promise<Metrics> {
    return this.api.metrics(await this.#id(), hours, signal);
  }

  /**
   * Change settings without touching what runs: name, metadata, auto-sleep,
   * auto-wake, auto-delete and network apply within a minute; `env` reaches
   * processes on the next start, restart, update or resize.
   * https://www.agent37.com/docs/agents-api/instances/edit.md
   */
  async configure(changes: InstanceSettings): Promise<InstanceInfo> {
    const body: InstanceChanges = {
      ...(changes.name !== undefined && { name: changes.name }),
      ...(changes.metadata !== undefined && { metadata: changes.metadata }),
      ...(changes.env !== undefined && { env: changes.env }),
      ...(changes.autoSleep !== undefined && { auto_sleep: changes.autoSleep }),
      ...(changes.idleTimeoutSeconds !== undefined && { idle_timeout_seconds: changes.idleTimeoutSeconds }),
      ...(changes.autoWake !== undefined && { auto_wake: changes.autoWake }),
      ...(changes.autoDeleteSeconds !== undefined && { auto_delete_seconds: changes.autoDeleteSeconds }),
      ...(changes.network !== undefined && { network: changes.network }),
    };
    return this.api.edit(await this.#id(), body);
  }

  /**
   * Change CPU, memory or disk (GB; disk only grows), and wait until it runs
   * again. A CPU or memory change recreates the container, so processes stop
   * (ones started with `restartOnBoot` come back); growing only the disk
   * normally leaves them running. A move to another host takes about a couple
   * of minutes per 10 GB of disk, so this waits up to 30 minutes.
   * https://www.agent37.com/docs/agents-api/instances/resize.md
   */
  async resize(resources: { cpu?: number; memory?: number; disk?: number }, signal?: AbortSignal): Promise<InstanceInfo> {
    const id = await this.#id();
    const result = await this.api.resize(id, resources);
    await this.api.waitUntilRunning(id, result.status, signal, 1800);
    return this.api.get(id);
  }

  /**
   * Pull the template's image again, or move to `template` (`name@2` pins or
   * rolls back; without it a pinned instance stays on its pin). A running
   * instance is recreated and this waits until it runs: files under the
   * disk's mount path (`/home/node`) stay, everything else is reset to the
   * image, and processes stop. A stopped instance stays stopped and uses the
   * new image when it next starts.
   * https://www.agent37.com/docs/agents-api/instances/update.md
   */
  async update(template?: string, signal?: AbortSignal): Promise<InstanceInfo> {
    const id = await this.#id();
    const result = await this.api.update(id, template);
    if (result.status !== 'stopped') await this.api.waitUntilRunning(id, result.status, signal);
    return this.api.get(id);
  }

  /**
   * Save the disk as a template revision under `name`; new instances made
   * from it start with these files. https://www.agent37.com/docs/agents-api/instances/snapshot.md
   */
  async snapshot(name: string, options: { description?: string } = {}): Promise<TemplateInfo> {
    return this.api.snapshot(await this.#id(), { name, ...options });
  }

  // ---- money: https://www.agent37.com/docs/agents-api/budgets.md ----

  /** What the instance may spend on Agent37's managed LLM and search, in micros ($1 = 1,000,000). $0 a month by default. */
  async budget(signal?: AbortSignal): Promise<Budget> {
    return this.api.budget(await this.#id(), signal);
  }

  async setMonthlyBudget(capMicros: number): Promise<Budget> {
    return this.api.setBudget(await this.#id(), capMicros);
  }

  /** The instance's managed spend for one UTC month (`YYYY-MM`, default this month). */
  async usage(month?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.api.instanceUsage(await this.#id(), month, signal);
  }

  // ---- lifecycle ----

  /** Start a stopped (or sleeping) instance and wait until it runs. Commands do this by themselves. */
  async start(signal?: AbortSignal): Promise<void> {
    const id = await this.#id();
    const { status } = await this.api.instance(id);
    await this.api.waitUntilRunning(id, status, signal);
  }

  /** Stop the instance: processes end, compute stops billing, the disk stays. Prefer `sleep()` for idle projects. */
  async stop(): Promise<void> {
    await this.api.transition(await this.#id(), 'stop');
  }

  /** A fresh boot on the same image and files: processes end, then those started with `restartOnBoot` come back. */
  async restart(signal?: AbortSignal): Promise<void> {
    const id = await this.#id();
    await this.api.waitUntilRunning(id, await this.api.transition(id, 'restart'), signal);
  }

  /** Put the instance to sleep now: processes freeze, only the disk is billed, the next request wakes it. */
  async sleep(): Promise<void> {
    await this.api.transition(await this.#id(), 'sleep');
  }

  /** Take back the public URL of a port. */
  async revokePublicUrl(port: number): Promise<void> {
    await this.api.deletePublicPort(await this.#id(), port);
  }

  /** Copy the instance, disk and environment included, into a new running one (about 2 s). */
  async fork(changes: { name?: string; metadata?: Record<string, string> } = {}, signal?: AbortSignal): Promise<Agent37Instance> {
    const copy = await this.api.fork(await this.#id(), changes);
    await whileNamingInstance(copy.id, () => this.api.waitUntilRunning(copy.id, copy.status, signal));
    const forked = new Agent37Instance({
      id: copy.id, api: this.api, workingDirectory: this.workingDirectory, user: this.#user,
      stripPlatformEnv: this.#stripEnv, stateDir: this.#stateDir, allowPorts: this.#allowPorts, urlStore: this.#urlStore,
      fileApi: this.#fileApiMode, fileSecret: this.#fileSecret, fileApiUrl: this.#fileApiUrl,
    });
    // The copy's file server holds the parent's secret; give it its own (exec stays the fallback).
    if (this.#fileApiMode !== 'off') await forked.setupFileApi(signal).catch(() => undefined);
    return forked;
  }

  /** Delete the instance and its disk. */
  async delete(): Promise<void> {
    await this.api.delete(await this.#id());
  }
}
