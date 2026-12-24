// One Agent37 instance and everything you do with it: commands, files,
// long-running processes, browser URLs, settings and lifecycle. No framework
// and no opinions about tools: call it from any agent framework, build your
// own tools on it (examples/tools is one way), or use Agent37Sandbox from
// mastra/ for Mastra's built-in tools.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Agent37Error } from './errors.js';
import {
  Agent37Api, isPreviewPort, validateId,
  type Budget, type ExecOptions, type ExecUser, type InstanceChanges, type InstanceInfo, type Metrics, type Network, type Output,
  type PortUrl, type TemplateInfo,
} from './client/api.js';
import {
  DEFAULT_STATE_DIR, STRIP_PLATFORM_ENV, ensureProcess, listProcesses, parseProcessList, processLogs, processStatus,
  startProcess, stopProcess, type ProcessEntry,
} from './client/background.js';
import {
  editFile, listFiles, readFile, runTogether, writeFile,
  type FileListEntry, type ListFilesOptions, type Run, type TextEdit,
} from './client/files.js';
import { quote } from './client/shell.js';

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
   * Which ports `url()` and `publicUrl()` may make links for (7681, 22022 and
   * 22023 never): a list, or a check that may ask the instance. Default: any
   * other port. On agent images, set it: they run a file browser, a dashboard
   * and a gateway behind the edge with no login of their own.
   */
  allowPorts?: number[] | ((port: number) => boolean | Promise<boolean>);
  /** Where links are kept for reuse. Default: this object's memory. See {@link UrlStore}. */
  urlStore?: UrlStore;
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
   * keeps the platform tokens out (guides/untrusted-code.md).
   */
  instanceEnv?: Record<string, string>;
  signal?: AbortSignal;
}

/** Settings `configure()` changes; send only what changes. */
export interface InstanceSettings {
  name?: string | null;
  /** Merged into the stored metadata; `null` clears it. */
  metadata?: Record<string, string> | null;
  /** Set (or with `null` unset) environment variables, effective on the next start, restart, update or resize. */
  env?: Record<string, string | null>;
  autoSleep?: boolean;
  idleTimeoutSeconds?: number;
  autoWake?: boolean;
  /** Delete the instance once it has stayed asleep or stopped this long; `null` turns it off. */
  autoDeleteSeconds?: number | null;
  /** Applies within seconds, without a restart. */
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

const WRITE_CONCURRENCY = 6;

function checkWorkingDirectory(path: string) {
  if (!posix.isAbsolute(path) || path.includes('\0')) {
    throw new Agent37Error('workingDirectory must be an absolute Linux path', 'INVALID_ARGUMENT');
  }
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
  readonly #ensuring = new Map<string, Promise<string>>();

  /**
   * Create an instance, wait until it runs, and make `workingDirectory` if it
   * was given. If waiting fails, the error's `details.instanceId` says which
   * instance to delete or retry: it exists and is billed.
   * https://www.agent37.com/docs/agents-api/instances/create.md
   */
  static async create(options: CreateInstanceOptions = {}): Promise<Agent37Instance> {
    const api = new Agent37Api(options.apiKey ?? process.env.AGENT37_API_KEY);
    checkWorkingDirectory(options.workingDirectory ?? '/home/node');
    const { autoSleep = true } = options;
    const created = await api.instance({
      key: options.idempotencyKey ?? randomUUID(),
      body: {
        template: options.template ?? 'agent37-base', name: options.name, type: options.type, region: options.region,
        resources: options.resources, metadata: options.metadata, network: options.network, env: options.instanceEnv,
        auto_sleep: autoSleep, idle_timeout_seconds: options.idleTimeoutSeconds ?? (autoSleep ? 300 : undefined),
        auto_wake: options.autoWake, auto_delete_seconds: options.autoDeleteSeconds,
        ...(options.budget && { budget: {
          monthly_cap_micros: options.budget.monthlyCapMicros, credit_micros: options.budget.creditMicros,
        } }),
      },
    });
    const instance = new Agent37Instance({ ...options, api, id: created.id });
    await whileNamingInstance(created.id, async () => {
      await api.waitUntilRunning(created.id, created.status, options.signal);
      if (options.workingDirectory) await instance.exec(`mkdir -p -- ${quote(options.workingDirectory)}`, { cwd: '/' });
    });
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
    const lines = [
      ...(this.#stripEnv ? [STRIP_PLATFORM_ENV] : []),
      `cd ${quote(cwd)} || exit 1`,
      timeoutSeconds ? `exec timeout -k 5 ${timeoutSeconds} sh -c ${quote(command)}` : command,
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
  writeFile(path: string, content: string | Buffer, signal?: AbortSignal): Promise<void> {
    return writeFile(this.#run, this.resolve(path), content, signal);
  }

  /**
   * Read a whole file of any size, text or binary: a `Buffer`, or a string
   * with `encoding`. Large files come in 360 KiB pieces, because exec output is
   * capped at 512 KB. A missing file throws an `Agent37Error` with code `NOT_FOUND`.
   */
  readFile(path: string): Promise<Buffer>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  async readFile(path: string, encoding?: BufferEncoding): Promise<Buffer | string> {
    const buffer = await readFile(this.#run, this.resolve(path));
    return encoding ? buffer.toString(encoding) : buffer;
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
    const paths = files.map(f => this.resolve(f.path));
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const i = next++;
        await writeFile(this.#run, paths[i]!, files[i]!.content, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(WRITE_CONCURRENCY, files.length) }, worker));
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
  async startProcess(name: string, command: string, options: StartOptions = {}): Promise<string> {
    const out = await this.#run(startProcess(name, command, {
      cwd: this.resolve(options.cwd ?? '.'), port: options.port, restartOnBoot: options.restartOnBoot,
      stripPlatformEnv: this.#stripEnv,
    }, this.#stateDir));
    if (out.exit_code !== 0) throw new Error(out.stderr.trim() || `The process ${name} did not start.`);
    return out.stdout.trim();
  }

  /** Stop a process and forget it. */
  async stopProcess(name: string): Promise<void> {
    const out = await this.#run(stopProcess(name, this.#stateDir));
    if (out.exit_code !== 0) throw new Error(out.stderr.trim() || `Could not stop ${name}.`);
  }

  /** Whether a process is known (was started and not stopped), whether it runs, its port and when it started (epoch seconds). */
  async processStatus(name: string): Promise<ProcessStatus> {
    const out = await this.#run(processStatus(name, this.#stateDir));
    if (out.exit_code !== 0) throw new Error(out.stderr.trim() || `Could not read the status of ${name}.`);
    return JSON.parse(out.stdout.trim()) as ProcessStatus;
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
   * saved command if not (and waiting for its port). Two calls at once share
   * one start. Fails for a name nothing was started under.
   */
  ensureProcess(name: string): Promise<string> {
    const running = this.#ensuring.get(name);
    if (running) return running;
    const started = this.#run(ensureProcess(name, this.#stateDir)).then(out => {
      if (out.exit_code !== 0) throw new Error(out.stderr.trim() || `${name} did not start.`);
      return out.stdout.trim();
    }).finally(() => this.#ensuring.delete(name));
    this.#ensuring.set(name, started);
    return started;
  }

  // ---- browser URLs ----

  /**
   * A private browser link to a port. Anyone holding it gets in until it
   * expires, and it can't be revoked earlier: keep it out of logs and away
   * from models (`maskedUrl` is safe). Refuses 7681, 22022, 22023 and ports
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
   * whether to run anything.
   */
  async info(): Promise<InstanceInfo> {
    return this.api.get(await this.#id());
  }

  /** CPU, memory and disk use over the last `hours`, with the limits. Doesn't wake the instance. */
  async metrics(hours = 1): Promise<Metrics> {
    return this.api.metrics(await this.#id(), hours);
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
   * Change CPU, memory or disk (GB; disk only grows). The container is
   * recreated, so processes stop; ones started with `restartOnBoot` come back.
   * https://www.agent37.com/docs/agents-api/instances/resize.md
   */
  async resize(resources: { cpu?: number; memory?: number; disk?: number }, signal?: AbortSignal): Promise<InstanceInfo> {
    const id = await this.#id();
    const result = await this.api.resize(id, resources);
    await this.api.waitUntilRunning(id, result.status, signal);
    return this.api.get(id);
  }

  /**
   * Move to the template's newest revision, or to `template` (`name@2` pins or
   * rolls back). Files under the disk's mount path (`/home/node`) stay;
   * everything else is reset to the image, and processes stop.
   * https://www.agent37.com/docs/agents-api/instances/update.md
   */
  async update(template?: string, signal?: AbortSignal): Promise<InstanceInfo> {
    const id = await this.#id();
    const result = await this.api.update(id, template);
    await this.api.waitUntilRunning(id, result.status, signal);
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
  async budget(): Promise<Budget> {
    return this.api.budget(await this.#id());
  }

  async setMonthlyBudget(capMicros: number): Promise<Budget> {
    return this.api.setBudget(await this.#id(), capMicros);
  }

  /** The instance's managed spend for one UTC month (`YYYY-MM`, default this month). */
  async usage(month?: string): Promise<Record<string, unknown>> {
    return this.api.instanceUsage(await this.#id(), month);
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
    return new Agent37Instance({
      id: copy.id, api: this.api, workingDirectory: this.workingDirectory, user: this.#user,
      stripPlatformEnv: this.#stripEnv, stateDir: this.#stateDir, allowPorts: this.#allowPorts, urlStore: this.#urlStore,
    });
  }

  /** Delete the instance and its disk. */
  async delete(): Promise<void> {
    await this.api.delete(await this.#id());
  }
}
