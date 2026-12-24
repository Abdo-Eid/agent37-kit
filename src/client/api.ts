// The Agent37 HTTP API: https://www.agent37.com/docs/agents-api
//
// Two hosts, one key:
//   api.agent37.com      creates, configures and manages instances and templates (Authorization: Bearer <key>)
//   sandbox.agent37.app  runs commands on an instance                          (X-Agent37-Key: <key>)
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent37Error } from '../errors.js';

const control = 'https://api.agent37.com/v1';
const execution = 'https://sandbox.agent37.app/v1';

export function validateId(id: string): void {
  if (typeof id !== 'string' || !/^[a-z0-9]{10}$/.test(id)) {
    throw new Agent37Error('Expected a 10-character Agent37 instance ID', 'INVALID_ARGUMENT');
  }
}

type Instance = { id: string; status: string; created?: number };
export type Output = { exit_code: number; stdout: string; stderr: string; truncated: boolean };
type Reply = { status: number; body: Record<string, unknown> };
type Json = Record<string, unknown>;

/** Who runs an exec: the image's default user, or root. Agent37 accepts nothing else. */
export type ExecUser = 'default' | 'root';

/** The 1 MB cap Agent37 puts on a whole exec request body, with room for the JSON around the command. */
export const MAX_EXEC_BODY_BYTES = 1_000_000;

export type PortUrl = { url: string; expiresAt?: Date };

/** Where an instance may connect: https://www.agent37.com/docs/agents-api/instance-network.md */
export type Network = 'allow-all' | 'deny-all' | { allow: string[] };

/** An instance as Agent37 returns it: https://www.agent37.com/docs/agents-api/instances/object.md */
export interface InstanceInfo {
  id: string;
  status: string;
  status_reason: { code: string; message: string; detail?: string; operation: string; at: number } | null;
  template: string;
  template_revision: number | null;
  image_digest: string | null;
  type: string;
  region: string;
  mount_path: string;
  resources: { cpu: number; memory: number; disk: number };
  url: string;
  public_ports: Array<{ port: number; url: string; prefix: string | null; label: string | null; created: number }>;
  name: string | null;
  metadata: Record<string, string> | null;
  auto_sleep: boolean;
  auto_wake: boolean;
  idle_timeout_seconds: number;
  auto_delete_seconds: number | null;
  network: Network;
  past_due: boolean;
  created: number;
  [field: string]: unknown;
}

/** What `PATCH /v1/instances/{id}` changes: https://www.agent37.com/docs/agents-api/instances/edit.md */
export interface InstanceChanges {
  name?: string | null;
  /** Merged into the stored metadata; `null` clears it. */
  metadata?: Record<string, string> | null;
  /** Set these variables (`null` unsets one). They reach processes on the next start, restart, update or resize, never on a wake. */
  env?: Record<string, string | null>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_wake?: boolean;
  auto_delete_seconds?: number | null;
  /** Applies within seconds, without a restart. */
  network?: Network;
}

/** An instance's managed-services budget, in micros (1,000,000 = $1): https://www.agent37.com/docs/agents-api/budgets.md */
export interface Budget {
  monthly_cap_micros: number;
  monthly_consumed_micros: number;
  monthly_remaining_micros: number;
  credit_remaining_micros: number;
  [field: string]: unknown;
}

/** Resource history, `[epochSeconds, value]` pairs: https://www.agent37.com/docs/agents-api/metrics.md */
export interface Metrics {
  series: { cpu_cores: Array<[number, number]>; memory_bytes: Array<[number, number]>; disk_bytes: Array<[number, number]> };
  limits: { cpu_cores: number; memory_bytes: number; disk_bytes: number };
  hours: number;
  [field: string]: unknown;
}

/** A template as Agent37 returns it: https://www.agent37.com/docs/agents-api/templates.md#the-template-object */
export interface TemplateInfo {
  name: string;
  scope: 'system' | 'workspace' | string;
  status: string;
  revision: number | null;
  image_digest?: string | null;
  description: string | null;
  default_port: number | null;
  public?: boolean;
  revisions?: Array<{ revision: number; image_digest: string; created: number; snapshot_id: string | null; size_bytes: number | null }>;
  [field: string]: unknown;
}

/**
 * Ports this client never makes a browser URL for:
 * - 7681: the browser terminal of `agent37-base` and the agent images (ttyd
 *   with `-W`, a writable bash as the default user). A link to it is a shell
 *   for whoever holds the link.
 * - 22022 and 22023: the platform's SSH and dashboard terminal.
 */
export const BLOCKED_PORTS: ReadonlySet<number> = new Set([7681, 22022, 22023]);

/** Whether `port` may be exposed as a browser URL. */
export function isPreviewPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535 && !BLOCKED_PORTS.has(port);
}

function checkPreviewPort(port: number): void {
  if (!isPreviewPort(port)) {
    throw new Agent37Error(`Port ${port} cannot be exposed (1-65535, not ${[...BLOCKED_PORTS].join(', ')})`, 'INVALID_ARGUMENT');
  }
}

/**
 * Waits before each retry of a refusal, about a minute in all. Agent37
 * refuses with `try_again` while an instance changes host, falls asleep or
 * wakes, and that was measured to last close to a minute.
 */
export const RETRY_WAITS_MS: readonly number[] = [500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000];

/** How often an exec is resent under the same `name` after a dropped connection or a 504. */
const MAX_EXEC_REPLAYS = 3;

export interface ExecOptions {
  signal?: AbortSignal;
  user?: ExecUser;
  /**
   * Return output Agent37 cut at 512 KB (with `truncated: true`) instead of
   * throwing `OUTPUT_TRUNCATED`. For output shown to a person or a model;
   * never for a command whose output is data.
   */
  allowTruncated?: boolean;
}

function invalidReply(): never {
  throw new Agent37Error('Invalid Agent37 response', 'INVALID_RESPONSE');
}

// Never include raw response bodies, request headers or command text in platform errors.
function errorCode(body: Json): string {
  const error = body.error;
  const code = typeof error === 'object' && error && 'code' in error ? error.code : error;
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
}

function checkName(name: string): void {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,62}(@[\w.-]+)?$/.test(name)) {
    throw new Agent37Error('Expected a template name (lowercase letters, digits and dashes)', 'INVALID_ARGUMENT');
  }
}

export class Agent37Api {
  readonly #key: string;

  constructor(apiKey?: string) {
    if (!apiKey?.trim()) throw new Agent37Error('Set AGENT37_API_KEY or pass apiKey', 'INVALID_ARGUMENT');
    this.#key = apiKey.trim();
  }

  // Node fetch stops waiting for headers after five minutes. Exec can take fifteen.
  async #request(method: string, path: string, data?: object, signal?: AbortSignal, createKey?: string): Promise<Reply> {
    const exec = path.endsWith('/exec');
    const url = (exec ? execution : control) + path;
    const headers: Record<string, string> = exec
      ? { 'X-Agent37-Key': this.#key }
      : { Authorization: `Bearer ${this.#key}` };
    if (data) headers['Content-Type'] = 'application/json';
    if (createKey) headers['Idempotency-Key'] = createKey;

    let replays = 0;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const deadline = AbortSignal.timeout(exec ? 915_000 : 180_000);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const reply = await new Promise<Reply>((resolve, reject) => {
        const req = https.request(url, { method, headers, signal: bounded }, res => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode!;
            let body;
            try { body = JSON.parse(raw); } catch { /* A proxy may return a non-JSON error. */ }
            resolve({ status, body: body && typeof body === 'object' ? body : {} });
          });
        });
        req.on('error', reject);
        req.on('socket', socket => socket.setKeepAlive(true, 15_000));
        req.end(data && JSON.stringify(data));
      }).catch(() => {
        signal?.throwIfAborted();
        return null;
      });

      // An exec carries a `name`, and Agent37 remembers a name while its command
      // runs and for 5 minutes after: the identical request returns that run's
      // result (waiting if it is still running) instead of running it again.
      // So a dropped connection or a 504 is resent, never answered blindly.
      // https://www.agent37.com/docs/agents-api/exec.md
      // A create with an Idempotency-Key is safe to resend too: the same key returns the same instance.
      if (!reply || (exec && reply.status === 504)) {
        if ((exec || createKey) && replays < MAX_EXEC_REPLAYS) {
          replays++;
          await delay(1000, undefined, { signal });
          continue;
        }
        if (!reply) {
          throw new Agent37Error(
            `Agent37 ${method} ${path} connection failed` + (exec ? '. The command may still be running.' : ''),
            'CONNECTION_FAILED',
          );
        }
      }

      const { status, body } = reply;
      if (status >= 200 && status < 300) return reply;
      const code = errorCode(body);
      // Refusals before anything happened are safe to repeat: `try_again` (waking,
      // falling asleep, moving host, or over 48 commands at once) and a failed wake.
      const wait = RETRY_WAITS_MS[attempt];
      const refused = ((status === 409 || status === 503) && code === 'try_again') ||
        (status === 503 && (code === 'wake_failed' || code === 'wake_timeout'));
      if (refused && wait !== undefined) {
        await delay(wait, undefined, { signal });
        continue;
      }
      throw new Agent37Error(
        `Agent37 ${method} ${path} failed (HTTP ${status}, ${code})` +
        (exec && status === 504 ? '. The command may still be running.' : ''),
        'API_ERROR', { status, code },
      );
    }
  }

  async #json<T>(method: string, path: string, data?: object, signal?: AbortSignal): Promise<T> {
    return (await this.#request(method, path, data, signal)).body as T;
  }

  // ---- instances: https://www.agent37.com/docs/agents-api/instances.md ----

  /** Create (`{ key, body }`, with `key` as the Idempotency-Key) or look up an instance: its id and status. */
  async instance(target: string | { key: string; body: object }): Promise<Instance> {
    const { body } = typeof target === 'string'
      ? await this.#request('GET', `/instances/${target}`)
      : await this.#request('POST', '/instances', target.body, undefined, target.key);
    if (typeof body.id !== 'string' || typeof body.status !== 'string') invalidReply();
    if (typeof target === 'string' && body.id !== target) invalidReply();
    validateId(body.id);
    return { id: body.id, status: body.status, created: typeof body.created === 'number' ? body.created : undefined };
  }

  /** The whole instance object. */
  async get(id: string): Promise<InstanceInfo> {
    validateId(id);
    const body = await this.#json<InstanceInfo>('GET', `/instances/${id}`);
    if (body.id !== id) invalidReply();
    return body;
  }

  /** Every instance in the workspace, newest first. Filter by `metadata` here: the API has no filter. */
  async list(filter: { metadata?: Record<string, string> } = {}): Promise<InstanceInfo[]> {
    const { data } = await this.#json<{ data?: InstanceInfo[] }>('GET', '/instances');
    if (!Array.isArray(data)) invalidReply();
    const wanted = Object.entries(filter.metadata ?? {});
    return data.filter(i => wanted.every(([k, v]) => i.metadata?.[k] === v));
  }

  /** Change settings without touching the running container (`PATCH`). Send only what changes. */
  async edit(id: string, changes: InstanceChanges): Promise<InstanceInfo> {
    validateId(id);
    if (!Object.keys(changes).length) throw new Agent37Error('Nothing to change', 'INVALID_ARGUMENT');
    return this.#json<InstanceInfo>('PATCH', `/instances/${id}`, changes);
  }

  /** Start, stop, restart or put to sleep. Returns the new status. */
  async transition(id: string, action: 'start' | 'stop' | 'sleep' | 'restart'): Promise<string> {
    validateId(id);
    const { body } = await this.#request('POST', `/instances/${id}/${action}`);
    if (body.id !== id || typeof body.status !== 'string') invalidReply();
    return body.status;
  }

  /**
   * Move to a template's newest image, or to `template` (`name@revision` to
   * pin or roll back). Resets everything outside the instance's disk
   * (`mount_path`); processes stop. https://www.agent37.com/docs/agents-api/instances/update.md
   */
  async update(id: string, template?: string): Promise<InstanceInfo> {
    validateId(id);
    if (template !== undefined) checkName(template);
    return this.#json<InstanceInfo>('POST', `/instances/${id}/update`, template ? { template } : {});
  }

  /**
   * Change CPU, memory (GB) or disk (GB, grow only). The container is
   * recreated; processes stop. https://www.agent37.com/docs/agents-api/instances/resize.md
   */
  async resize(id: string, resources: { cpu?: number; memory?: number; disk?: number }): Promise<InstanceInfo> {
    validateId(id);
    return this.#json<InstanceInfo>('POST', `/instances/${id}/resize`, resources);
  }

  /**
   * Copy an instance, disk and environment included, into a new one with its
   * own ID, URLs and budget. `body` takes create options to change (`name`,
   * `metadata`, `resources`, `auto_sleep`, …). https://www.agent37.com/docs/agents-api/instances/fork.md
   */
  async fork(id: string, body: object = {}): Promise<Instance> {
    validateId(id);
    const { body: reply } = await this.#request('POST', `/instances/${id}/fork`, body);
    if (typeof reply.id !== 'string' || typeof reply.status !== 'string') invalidReply();
    validateId(reply.id);
    return { id: reply.id, status: reply.status, created: typeof reply.created === 'number' ? reply.created : undefined };
  }

  /**
   * Save an instance's disk as a template (a new revision if the name exists);
   * instances created from it start with those files.
   * https://www.agent37.com/docs/agents-api/instances/snapshot.md
   */
  async snapshot(id: string, options: { name: string; description?: string; mode?: 'filesystem' | 'full' }): Promise<TemplateInfo> {
    validateId(id);
    checkName(options.name);
    return this.#json<TemplateInfo>('POST', `/instances/${id}/snapshot`, options);
  }

  /**
   * Start an instance that sleeps or is stopped, and wait (up to two minutes)
   * until it runs. `status` is the one a create or lookup just returned.
   */
  async waitUntilRunning(id: string, status: string, signal?: AbortSignal): Promise<void> {
    let state = status;
    if (state === 'sleeping' || state === 'stopped') state = await this.transition(id, 'start');
    for (let i = 0; i < 120 && ['provisioning', 'starting', 'waking', 'restarting', 'updating'].includes(state); i++) {
      await delay(1000, undefined, { signal });
      state = (await this.instance(id)).status;
    }
    if (state !== 'running') throw new Agent37Error(`Agent37 instance ${id} is ${state}`, 'START_FAILED');
  }

  /** Delete an instance and its disk. An instance that is already gone counts as deleted. */
  async delete(id: string): Promise<void> {
    validateId(id);
    try {
      const { body } = await this.#request('DELETE', `/instances/${id}`);
      if (body.id !== id || body.deleted !== true) invalidReply();
    } catch (error) {
      if (error instanceof Agent37Error && error.details?.status === 404 && error.details.code === 'not_found') return;
      throw error;
    }
  }

  // ---- commands: https://www.agent37.com/docs/agents-api/exec.md ----

  /**
   * Run `command` with `sh -c` and wait for it. A failing command is a normal
   * result. Refusals are retried for about a minute; a stopped instance is
   * started first. Agent37 answers 504 after 15 minutes, and a 504 or a
   * dropped connection is resent under the same `name` (up to three times, so
   * up to an hour in all): the command runs once. To bound a command, wrap it
   * in `timeout` (`Agent37Instance.exec` has a `timeoutSeconds` option).
   */
  async exec(id: string, command: string, options: ExecOptions = {}): Promise<Output> {
    const { signal, user = 'default', allowTruncated = false } = options;
    const request = { command, name: randomUUID(), ...(user === 'root' && { user: 'root' }) };
    let reply: Reply;
    try {
      reply = await this.#request('POST', `/instances/${id}/exec`, request, signal);
    } catch (error) {
      // A stopped instance (unlike a sleeping one) refuses exec with 400 before
      // running anything: start it and send the command again.
      if (!(error instanceof Agent37Error) || error.details?.status !== 400) throw error;
      const { status } = await this.instance(id);
      if (status !== 'stopped') throw error;
      await this.waitUntilRunning(id, status, signal);
      reply = await this.#request('POST', `/instances/${id}/exec`, request, signal);
    }
    const { body } = reply;
    if (!Number.isInteger(body.exit_code) || typeof body.stdout !== 'string' ||
        typeof body.stderr !== 'string' || typeof body.truncated !== 'boolean') invalidReply();
    if (body.truncated && !allowTruncated) {
      throw new Agent37Error('Agent37 truncated stdout or stderr at 512 KB. Redirect large output to a file.', 'OUTPUT_TRUNCATED');
    }
    return body as Output;
  }

  // ---- links: https://www.agent37.com/docs/agents-api/urls.md ----

  /**
   * A browser URL for a port. With `embed` the token is part of the hostname,
   * so every request a framed page makes carries it; without it the first
   * request turns the token into a `SameSite=Lax` cookie, which a page framed
   * by another site never sends.
   */
  async signedUrl(id: string, port: number, ttlSeconds: number, embed: boolean): Promise<PortUrl> {
    checkPreviewPort(port);
    const { body } = await this.#request('POST', `/instances/${id}/signed-url`,
      { port, ttl_seconds: ttlSeconds, ...(embed && { embed: true }) });
    if (typeof body.url !== 'string' || !body.url.startsWith('https://')) invalidReply();
    const expires = typeof body.expires_at === 'number' ? new Date(body.expires_at * 1000) : undefined;
    return { url: body.url, ...(expires && { expiresAt: expires }) };
  }

  /**
   * The unauthenticated URL of a public port, creating the port's entry if it
   * has none. https://www.agent37.com/docs/agents-api/public-ports.md
   */
  async publicPort(id: string, port: number, prefix?: string): Promise<PortUrl> {
    checkPreviewPort(port);
    try {
      const { body } = await this.#request('POST', `/instances/${id}/public-ports`, { port, ...(prefix && { prefix }) });
      if (typeof body.url !== 'string') invalidReply();
      return { url: body.url };
    } catch (error) {
      // One URL per port: an existing entry (made by an earlier process) is reused as it is.
      if (!(error instanceof Agent37Error) || error.details?.code !== 'public_port_exists') throw error;
      const entry = (await this.publicPorts(id)).find(p => p.port === port);
      if (typeof entry?.url !== 'string') invalidReply();
      return { url: entry.url };
    }
  }

  async publicPorts(id: string): Promise<InstanceInfo['public_ports']> {
    const body = await this.#json<Json>('GET', `/instances/${id}/public-ports`);
    const list = Array.isArray(body.data) ? body.data : Array.isArray(body.public_ports) ? body.public_ports : null;
    if (!list) invalidReply();
    return list as InstanceInfo['public_ports'];
  }

  /** Take a public URL away (in seconds, at the edge). A port that has none counts as done. */
  async deletePublicPort(id: string, port: number): Promise<void> {
    try {
      await this.#request('DELETE', `/instances/${id}/public-ports/${port}`);
    } catch (error) {
      if (error instanceof Agent37Error && error.details?.status === 404) return;
      throw error;
    }
  }

  // ---- money: https://www.agent37.com/docs/agents-api/budgets.md and billing.md ----

  /** What the instance may spend on Agent37's managed LLM and search. $0 a month by default. */
  budget(id: string): Promise<Budget> {
    return this.#json<Budget>('GET', `/instances/${id}/budget`);
  }

  setBudget(id: string, monthlyCapMicros: number): Promise<Budget> {
    if (!Number.isSafeInteger(monthlyCapMicros) || monthlyCapMicros < 0) {
      throw new Agent37Error('monthlyCapMicros must be a non-negative integer', 'INVALID_ARGUMENT');
    }
    return this.#json<Budget>('PATCH', `/instances/${id}/budget`, { monthly_cap_micros: monthlyCapMicros });
  }

  /** One-time headroom on top of the monthly cap. The same `idempotencyKey` never adds twice. */
  topUpBudget(id: string, amountMicros: number, idempotencyKey?: string): Promise<Budget> {
    return this.#json<Budget>('POST', `/instances/${id}/budget/top-up`,
      { amount_micros: amountMicros, ...(idempotencyKey && { idempotency_key: idempotencyKey }) });
  }

  /** The instance's managed spend for one UTC month (`YYYY-MM`, default this month). */
  instanceUsage(id: string, month?: string): Promise<Json> {
    return this.#json<Json>('GET', `/instances/${id}/usage${month ? `?month=${encodeURIComponent(month)}` : ''}`);
  }

  /** Everything the workspace spent, by day, instance and model, for up to 90 days (`YYYY-MM-DD`). */
  usage(window: { from?: string; to?: string } = {}): Promise<Json> {
    const query = new URLSearchParams(Object.entries(window).filter(([, v]) => v) as Array<[string, string]>).toString();
    return this.#json<Json>('GET', `/usage${query ? `?${query}` : ''}`);
  }

  /**
   * CPU, memory and disk use, sampled about once a minute on the host, with
   * the instance's limits. Read from Agent37, not from the instance, so it
   * doesn't wake a sleeping one. Memory is empty on `vm` and `performance`
   * instances. https://www.agent37.com/docs/agents-api/metrics.md
   */
  metrics(id: string, hours = 1): Promise<Metrics> {
    validateId(id);
    return this.#json<Metrics>('GET', `/instances/${id}/metrics?hours=${Math.max(1, Math.floor(hours))}`);
  }

  /** The wallet balance and the workspace's limits. */
  billing(): Promise<Json> {
    return this.#json<Json>('GET', '/billing');
  }

  // ---- templates: https://www.agent37.com/docs/agents-api/templates.md ----

  /** System templates first, then your workspace's, by name. */
  async templates(): Promise<TemplateInfo[]> {
    const { data } = await this.#json<{ data?: TemplateInfo[] }>('GET', '/templates');
    if (!Array.isArray(data)) invalidReply();
    return data;
  }

  /** One template with its revisions, or `null` if there is none by that name. */
  async template(name: string): Promise<TemplateInfo | null> {
    checkName(name);
    try {
      return await this.#json<TemplateInfo>('GET', `/templates/${name}`);
    } catch (error) {
      if (error instanceof Agent37Error && error.details?.status === 404) return null;
      throw error;
    }
  }

  /** Change a workspace template's description, default port or visibility. */
  editTemplate(name: string, changes: { description?: string | null; default_port?: number | null; public?: boolean }): Promise<TemplateInfo> {
    checkName(name);
    return this.#json<TemplateInfo>('PATCH', `/templates/${name}`, changes);
  }

  /** Delete a workspace template. Instances made from it keep running. A missing template counts as deleted. */
  async deleteTemplate(name: string): Promise<void> {
    checkName(name);
    try {
      await this.#request('DELETE', `/templates/${name}`);
    } catch (error) {
      if (error instanceof Agent37Error && error.details?.status === 404) return;
      throw error;
    }
  }

  /**
   * Build a template in the cloud from a gzipped tar with a `Dockerfile` at
   * its root (see `packFolder`), publish it as the next revision of `name`,
   * and return the template. Agent37 can't cancel a build. Builds are free
   * while the wallet has a balance; they time out after 45 minutes.
   */
  async buildTemplate(options: {
    name: string; context: Buffer; defaultPort?: number; description?: string;
    onLog?: (text: string) => void; signal?: AbortSignal;
  }): Promise<TemplateInfo> {
    const { name, context, onLog, signal } = options;
    checkName(name);
    const build = await this.#json<{ id?: string; upload_url?: string }>('POST', '/template-builds', {
      name, size_bytes: context.length,
      ...(options.defaultPort && { default_port: options.defaultPort }),
      ...(options.description && { description: options.description }),
    }, signal);
    if (typeof build.id !== 'string' || typeof build.upload_url !== 'string') invalidReply();
    const put = await fetch(build.upload_url, {
      method: 'PUT', body: new Uint8Array(context), headers: { 'Content-Type': 'application/gzip' }, signal,
    });
    if (!put.ok) throw new Agent37Error(`Template upload failed (HTTP ${put.status})`, 'API_ERROR', { status: put.status });
    await this.#request('POST', `/template-builds/${build.id}/start`, {}, signal);

    // Polling the finished build is what registers the template.
    let offset = 0;
    for (;;) {
      await delay(5000, undefined, { signal });
      const state = await this.#json<Json>('GET', `/template-builds/${build.id}/logs?offset=${offset}`, undefined, signal);
      if (typeof state.data === 'string' && state.data) onLog?.(state.data); // the Docker build output from `offset`
      if (typeof state.offset === 'number') offset = state.offset;
      if (state.status === 'succeeded') break;
      if (state.status === 'failed' || state.status === 'cancelled') {
        const reason = typeof state.error === 'string' ? state.error : typeof state.error === 'object' ? JSON.stringify(state.error) : 'unknown';
        throw new Agent37Error(`Template build failed: ${reason.slice(0, 300)}`, 'API_ERROR');
      }
    }
    const template = await this.template(name);
    if (!template) invalidReply();
    return template;
  }
}
