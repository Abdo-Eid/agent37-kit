import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  MastraSandbox, SandboxAbortError, SandboxError,
  type CommandResult, type ExecuteCommandOptions, type MastraSandboxOptions,
  type ProviderStatus, type SandboxFileInput, type SandboxInfo, type SandboxNetworking, type SandboxStartOptions,
  type SandboxStartResult, type WriteFilesOptions,
} from '@mastra/core/workspace';
import { Agent37Api, isPreviewPort, validateId, type ExecUser } from '../client/api.js';
import type { Run } from '../client/files.js';
import { prepare } from './command.js';
import { Agent37Filesystem } from './filesystem.js';
import { checkFile, upload } from './write-files.js';
import { Agent37Instance, type InstanceOptions, type UrlStore } from '../instance.js';

/** How `networking.getPortUrl()` exposes a port. */
export interface Agent37PreviewOptions {
  /**
   * - `embed` (default): a signed URL with the token in its hostname. Works in
   *   an `<iframe>` on another site and in its own tab, for the page and all its
   *   requests. Each new URL has a new hostname.
   * - `signed`: a signed URL whose token becomes a cookie on first visit. Works
   *   in its own tab; inside an `<iframe>` on another site the cookie is not sent.
   * - `public`: a permanent URL that anyone can open without a credential.
   */
  mode?: 'embed' | 'signed' | 'public';
  /** Lifetime of a signed URL in seconds, 60–604800. Default 3600. A URL is reused until half its life is gone. */
  ttlSeconds?: number;
  /** `public` mode only: a readable, guessable hostname `{prefix}-{instanceId}` instead of a random one. */
  prefix?: string;
}

export interface Agent37SandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /** Defaults to AGENT37_API_KEY. */
  apiKey?: string;
  /** Reconnect to exactly this instance. Destroying the workspace will delete it. */
  instanceId?: string;
  /** New instances only: a system template, one of your workspace templates, `name@version` to pin. Default `agent37-base`. */
  template?: string;
  /** New instances only. */
  type?: 'default' | 'vm' | 'performance';
  /** New instances only. `eu` and `ap-south` need `type: 'vm'` or `'performance'`. */
  region?: 'us' | 'eu' | 'ap-south';
  /** New instances only: vCPUs, memory in GB and disk in GB, e.g. `{ cpu: 4, memory: 8, disk: 12 }`. */
  resources?: { cpu?: number; memory?: number; disk?: number };
  /** New instances only: a label shown in the Agent37 dashboard. */
  instanceName?: string;
  /**
   * New instances only: environment variables for the instance itself, set at
   * creation and kept across restarts and wakes. Unlike `env`, which Mastra
   * adds to each command.
   */
  instanceEnv?: Record<string, string>;
  metadata?: Record<string, string>;
  /** New instances only. Default true: an idle instance sleeps and costs only its disk. */
  autoSleep?: boolean;
  /** New instances only: seconds idle before it sleeps, 300-259200. */
  idleTimeoutSeconds?: number;
  /** New instances only: delete it once it has stayed asleep or stopped this long, 3600-31536000 seconds. */
  autoDeleteSeconds?: number;
  /** New instances only. Change it later with `sandbox.instance.configure({ network })`. */
  network?: 'allow-all' | 'deny-all';
  /** Run commands and file operations as `root` instead of the image's default user. */
  user?: ExecUser;
  /**
   * Remove the variables Agent37 adds to every instance (`AGENT37_*`,
   * `OPENCLAW_*`) from commands and processes. Hygiene, not a security
   * boundary: see guides/untrusted-code.md. Default false.
   */
  stripPlatformEnv?: boolean;
  /** How `networking.getPortUrl()` exposes ports. */
  preview?: Agent37PreviewOptions;
  /**
   * The only ports that get URLs, e.g. `[5173]` (7681, 22022 and 22023 never
   * do). Set it on agent images, which run their own services behind the edge
   * without a login of their own (guides/custom-templates.md).
   */
  allowPorts?: number[];
  /** Where URLs are kept for reuse, shared with `sandbox.instance`. See {@link UrlStore}. */
  urlStore?: UrlStore;
  /** Folder for process state on the instance. See {@link InstanceOptions.stateDir}. */
  stateDir?: string;
}

interface PreviewSettings {
  mode: 'embed' | 'signed' | 'public';
  ttlSeconds: number;
  prefix?: string;
}

function checkRange(name: string, value: number | undefined, min: number, max: number) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    throw new SandboxError(`${name} must be an integer from ${min} to ${max}`, 'INVALID_ARGUMENT');
  }
}

function invalid(message: string): never {
  throw new SandboxError(message, 'INVALID_ARGUMENT');
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new SandboxAbortError('Agent37 operation', signal.reason);
}

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const PREFIX = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;

export class Agent37Sandbox extends MastraSandbox {
  readonly id: string;
  readonly name = 'Agent37Sandbox';
  readonly provider = 'agent37';
  status: ProviderStatus = 'pending';
  readonly #api: Agent37Api;
  readonly #create: { key: string; body: object };
  readonly #user: ExecUser;
  readonly #stripEnv: boolean;
  readonly #preview: PreviewSettings;
  readonly #instanceOptions: Pick<InstanceOptions, 'allowPorts' | 'urlStore' | 'stateDir'>;
  #filesystem?: Agent37Filesystem;
  #instance?: Agent37Instance;
  #instanceId?: string;
  #createdAt = new Date();

  /**
   * Browser URLs for ports in the instance (`preview.mode`). Returns `null`
   * before the sandbox has started, for an invalid port, for a port in
   * `BLOCKED_PORTS` (7681 is the base and agent images' writable browser
   * terminal), for a port missing from `preview.ports` when that is set, or
   * when Agent37 refuses; nothing is started just to make a URL.
   */
  override readonly networking: SandboxNetworking = { getPortUrl: port => this.#portUrl(port) };

  constructor(options: Agent37SandboxOptions = {}) {
    const { apiKey, instanceId, template, type, region, resources, instanceName, instanceEnv, metadata, autoSleep,
      idleTimeoutSeconds, autoDeleteSeconds, network, user = 'default', stripPlatformEnv = false, preview = {},
      allowPorts, urlStore, stateDir, workingDirectory = '/home/node', ...base } = options;
    super({ ...base, workingDirectory, name: 'Agent37Sandbox' });
    if (!posix.isAbsolute(workingDirectory) || workingDirectory.includes('\0')) {
      invalid('workingDirectory must be an absolute Linux path');
    }
    if (instanceId !== undefined) {
      validateId(instanceId);
      const createOnly = [template, type, region, resources, instanceName, instanceEnv, metadata, autoSleep,
        idleTimeoutSeconds, autoDeleteSeconds, network];
      if (createOnly.some(v => v !== undefined)) invalid('Cannot apply create options to an existing instance');
    }
    checkRange('idleTimeoutSeconds', idleTimeoutSeconds, 300, 259200);
    checkRange('autoDeleteSeconds', autoDeleteSeconds, 3600, 31536000);
    if (autoSleep === false && idleTimeoutSeconds !== undefined) invalid('idleTimeoutSeconds requires autoSleep');
    if (template !== undefined && !/^[\w./-]+(@[\w.-]+)?$/.test(template)) invalid('Invalid template name');
    if (region !== undefined && !['us', 'eu', 'ap-south'].includes(region)) invalid('region must be us, eu or ap-south');
    for (const [key, value] of Object.entries(resources ?? {})) {
      if (!['cpu', 'memory', 'disk'].includes(key)) invalid(`Unknown resource ${key}`);
      checkRange(`resources.${key}`, value, 1, 1024);
    }
    for (const [key, value] of Object.entries(instanceEnv ?? {})) {
      if (!ENV_NAME.test(key)) invalid('instanceEnv names are uppercase letters, digits and underscores, starting with a letter');
      if (typeof value !== 'string' || value.includes('\0')) invalid('instanceEnv values must be strings without NUL bytes');
    }
    if (!['default', 'root'].includes(user)) invalid("user must be 'default' or 'root'");
    const { mode = 'embed', ttlSeconds = 3600, prefix } = preview;
    if (allowPorts !== undefined && (!Array.isArray(allowPorts) || !allowPorts.every(isPreviewPort))) {
      invalid('allowPorts must list ports from 1 to 65535, not 7681, 22022 or 22023');
    }
    if (!['embed', 'signed', 'public'].includes(mode)) invalid("preview.mode must be 'embed', 'signed' or 'public'");
    checkRange('preview.ttlSeconds', ttlSeconds, 60, 604800);
    if (prefix !== undefined && (mode !== 'public' || !PREFIX.test(prefix))) {
      invalid('preview.prefix is 1-30 lowercase letters, digits or inner hyphens, and needs mode public');
    }

    this.#api = new Agent37Api(apiKey ?? process.env.AGENT37_API_KEY);
    this.#instanceId = instanceId;
    this.#user = user;
    this.#stripEnv = stripPlatformEnv;
    this.#preview = { mode, ttlSeconds, ...(prefix && { prefix }) };
    this.#instanceOptions = { ...(allowPorts && { allowPorts: [...allowPorts] }), urlStore, stateDir };
    this.id = instanceId ?? `mastra-${randomUUID()}`;
    const sleeps = autoSleep ?? true;
    this.#create = {
      key: randomUUID(),
      body: {
        template: template ?? 'agent37-base', type, region, resources: resources && { ...resources },
        name: instanceName, env: instanceEnv && { ...instanceEnv }, metadata: metadata && { ...metadata }, network,
        // 300 s, Agent37's minimum, like Agent37Instance.create (Agent37's own default is 900).
        auto_sleep: sleeps, idle_timeout_seconds: idleTimeoutSeconds ?? (sleeps ? 300 : undefined),
        auto_delete_seconds: autoDeleteSeconds,
      },
    };
  }

  /** Save this ID after start() to reconnect from another process. */
  get instanceId(): string | undefined {
    return this.#instanceId;
  }

  /**
   * The same instance as an {@link Agent37Instance}, for what Mastra's
   * sandbox contract doesn't cover: long-running processes, in-place edits,
   * links, settings, sleep and fork. Starts the sandbox on first use, and uses
   * its working directory, user, `stripPlatformEnv`, `allowPorts`, `urlStore`
   * and `stateDir`.
   */
  get instance(): Agent37Instance {
    return this.#instance ??= new Agent37Instance({
      id: async () => {
        await this.ensureRunning();
        return this.#instanceId!;
      },
      api: this.#api,
      workingDirectory: this.workingDirectory,
      user: this.#user,
      stripPlatformEnv: this.#stripEnv,
      ...this.#instanceOptions,
    });
  }

  /**
   * The instance's disk as a Mastra filesystem. Pass it to the workspace to
   * give the agent file tools on the same files its commands see:
   * `new Workspace({ sandbox, filesystem: sandbox.filesystem })`.
   * Uses the same user as commands. Starts the sandbox on first use.
   */
  get filesystem(): Agent37Filesystem {
    return this.#filesystem ??= new Agent37Filesystem({
      id: `${this.id}-filesystem`,
      basePath: this.workingDirectory!,
      run: this.#run,
    });
  }

  /** One raw exec as the configured user, starting the sandbox first (and the instance, if it was stopped). */
  readonly #run: Run = async (command, signal) => {
    await this.ensureRunning();
    return this.#api.exec(this.#instanceId!, command, { signal, user: this.#user });
  };

  override async start({ abortSignal }: SandboxStartOptions = {}): Promise<SandboxStartResult> {
    checkAbort(abortSignal);
    const previous = this.#instanceId;
    // Finish the create even if cancelled so destroy() always has the returned ID.
    const instance = await this.#api.instance(previous ?? this.#create);
    this.#instanceId = instance.id;
    if (typeof instance.created === 'number') this.#createdAt = new Date(instance.created * 1000);
    checkAbort(abortSignal);

    await this.#api.waitUntilRunning(instance.id, instance.status, abortSignal);
    checkAbort(abortSignal);
    return { outcome: previous ? 'connected' : 'created' };
  }

  // Route direct calls through Mastra's hooks. Workspace invokes the wrappers itself.
  override async stop(): Promise<void> {
    if (this.status === 'destroyed') return;
    if (this.status !== 'stopping') return this._stop();
    if (this.#instanceId && await this.#api.transition(this.#instanceId, 'stop') !== 'stopped') {
      throw new SandboxError('Agent37 did not confirm stop', 'STOP_FAILED');
    }
  }

  override async destroy(): Promise<void> {
    if (this.status !== 'destroying') return this._destroy();
    if (this.#instanceId) await this.#api.delete(this.#instanceId);
  }

  override async executeCommand(command: string, args: string[] = [], options: ExecuteCommandOptions = {}): Promise<CommandResult> {
    checkAbort(options.abortSignal);
    const run = prepare(command, args, {
      ...options, cwd: options.cwd ?? this.workingDirectory, env: { ...this.getEnv(), ...options.env },
    }, { user: this.#user, platformEnv: this.#stripEnv ? 'strip' : 'inherit' });
    await this.ensureRunning();
    checkAbort(options.abortSignal);
    return run(this.#api, this.#instanceId!);
  }

  override async writeFiles(files: SandboxFileInput[], options: WriteFilesOptions = {}): Promise<void> {
    checkAbort(options.abortSignal);
    files.forEach(checkFile);
    if (!files.length) return;
    await this.ensureRunning();
    // A few at a time: each exec is a round trip, and an instance runs up to 48 commands at once.
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        checkAbort(options.abortSignal);
        await upload(this.#run, this.workingDirectory!, files[next++]!, options.abortSignal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
  }

  // Through `instance`, so this and `sandbox.instance.url()` share one link per port.
  async #portUrl(port: number): Promise<string | null> {
    // `instance` refuses ports outside `allowPorts`; that, like any refusal, is a null here.
    if (!isPreviewPort(port) || !this.#instanceId) return null;
    try {
      const { mode, ttlSeconds, prefix } = this.#preview;
      return mode === 'public'
        ? await this.instance.publicUrl(port, prefix)
        : (await this.instance.url(port, { mode, ttlSeconds })).url;
    } catch (error) {
      this.logger?.warn?.(`Agent37 could not expose port ${port}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  override async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.id, name: this.name, provider: this.provider, status: this.status,
      createdAt: this.#createdAt, metadata: { instanceId: this.#instanceId },
    };
  }

  override getInstructions(): string {
    return `Run shell commands in a persistent Agent37 Linux sandbox. Default directory: ${this.workingDirectory}. Save large outputs in files.`;
  }
}
