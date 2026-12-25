// The Agent37 HTTP API: https://www.agent37.com/docs/agents-api/overview.md
//
// Three addresses, one key:
//   api.agent37.com            creates, configures and manages instances and templates (Authorization: Bearer <key>)
//   sandbox.agent37.app        runs commands on an instance                          (X-Agent37-Key: <key>)
//   {id}-{port}.agent37.app    a port of the instance, through Agent37's edge          (X-Agent37-Key: <key>)
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent37Error } from '../errors.js';

const CONTROL_HOST = 'https://api.agent37.com/v1';
const EXEC_HOST = 'https://sandbox.agent37.app/v1';

/** Throws unless `id` has the shape of an Agent37 instance ID: ten lowercase letters or digits. */
export function validateId(id: string): void {
  if (typeof id === 'string' && /^[a-z0-9]{10}$/.test(id)) return;
  throw new Agent37Error('An Agent37 instance ID is 10 lowercase letters or digits', 'INVALID_ARGUMENT');
}

type Json = Record<string, unknown>;
/** The part of an instance most calls need. */
type InstanceRef = { id: string; status: string; created?: number };
export type Output = { exit_code: number; stdout: string; stderr: string; truncated: boolean };
/** An HTTP answer with its JSON body (`{}` when the body isn't a JSON object). */
type Answer = { status: number; body: Json };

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
  /**
   * Set these variables (`null` unsets one). They reach processes on the next
   * start, restart, update or resize of CPU or memory, never on a wake.
   */
  env?: Record<string, string | null>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_wake?: boolean;
  auto_delete_seconds?: number | null;
  /** Applies within a minute, without a restart. */
  network?: Network;
}

/** What `update` answers: the resulting status and image, not the whole instance. */
export interface UpdateResult {
  id: string;
  status: string;
  template?: string;
  image_ref?: string;
  image_digest?: string | null;
  template_revision?: number | null;
  [field: string]: unknown;
}

/** What `resize` answers: the resulting status and resources, not the whole instance. */
export interface ResizeResult {
  id: string;
  status: string;
  resources?: { cpu: number; memory: number; disk: number };
  [field: string]: unknown;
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
 * - 3737: the instance's own API port, which `https://{id}.agent37.app`
 *   serves behind the API key: Agent37's gateway on agent images (chat and
 *   file API), the kit's file server where you run one. A link to it would
 *   skip the key.
 * - 22022 and 22023: the platform's SSH and dashboard terminal.
 */
export const BLOCKED_PORTS: ReadonlySet<number> = new Set([3737, 7681, 22022, 22023]);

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

function malformed(): never {
  throw new Agent37Error('Agent37 answered without the documented fields', 'INVALID_RESPONSE');
}

/**
 * The error code of a failed answer, `{ error: { code } }` or `{ error: "code" }`,
 * if it looks like one. Error messages carry only this code and the HTTP
 * status: a body, a header or a command can hold a secret.
 */
function codeOf(body: Json): string {
  const field = body.error;
  const raw = field !== null && typeof field === 'object' ? (field as Json).code : field;
  if (typeof raw !== 'string' || !/^[a-z_]{1,64}$/.test(raw)) return 'unknown';
  return raw;
}

/**
 * A refusal after which the same request can go again: `try_again` (the
 * instance is waking, falling asleep or changing host, or over 48 commands run
 * at once) and a wake that failed or timed out. One exception: a template
 * build whose start was refused is left `failed`, so `buildTemplate` makes a
 * new build instead of resending.
 */
function isRefusal(status: number, code: string): boolean {
  if (code === 'try_again') return status === 409 || status === 503;
  return status === 503 && (code === 'wake_failed' || code === 'wake_timeout');
}

/** The id, status and creation time of an instance answer, checked. */
function toRef(body: Json): InstanceRef {
  const { id, status, created } = body;
  if (typeof id !== 'string' || typeof status !== 'string') malformed();
  validateId(id);
  const ref: InstanceRef = { id, status };
  if (typeof created === 'number') ref.created = created;
  return ref;
}

/** Read a small answer body as text, at most `max` bytes. */
export async function readText(stream: AsyncIterable<Buffer | string>, max = 1_000_000): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    const chunk = typeof part === 'string' ? Buffer.from(part) : part;
    size += chunk.length;
    if (size > max) break;
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

function parseBody(text: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === 'object') return value as Json;
  } catch {
    // Not JSON: a proxy's error page, say.
  }
  return {};
}

/**
 * Send one HTTPS request and read the whole answer, or get `null` when none
 * came (refused, reset, cut off by `signal`). This uses node:https rather than
 * fetch because Node's fetch stops waiting for response headers after five
 * minutes, and an exec can take fifteen.
 */
function roundTrip(url: string, method: string, headers: Record<string, string>, payload: string | undefined,
  signal: AbortSignal): Promise<Answer | null> {
  return new Promise(settle => {
    // Called through the module object, so tests can replace https.request.
    const req = https.request(url, { method, headers, signal }, res => {
      // Decoded as text as it arrives, so a character split between two chunks stays whole.
      res.setEncoding('utf8');
      const parts: string[] = [];
      res.on('data', (part: string) => parts.push(part));
      res.on('error', () => settle(null));
      res.on('end', () => settle({ status: res.statusCode ?? 0, body: parseBody(parts.join('')) }));
    });
    req.on('error', () => settle(null));
    // TCP keep-alive probes, so a quiet 15-minute exec isn't dropped as idle on the way.
    req.on('socket', socket => socket.setKeepAlive(true, 15_000));
    req.end(payload);
  });
}

/** A template name you create or build: lowercase letters, digits and dashes. */
function checkName(name: string): void {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,62}$/.test(name)) {
    throw new Agent37Error('Expected a template name (lowercase letters, digits and dashes)', 'INVALID_ARGUMENT');
  }
}

/**
 * Throws unless `ref` can name a template to run: `name`, `name@revision`,
 * or another workspace's `{workspace_id}/{name}`.
 */
export function checkTemplateRef(ref: string): void {
  if (typeof ref !== 'string' || !/^([\w-]{1,64}\/)?[a-z][a-z0-9-]{1,62}(@[\w.-]{1,64})?$/.test(ref)) {
    throw new Agent37Error('Expected a template (name, name@revision or workspace/name)', 'INVALID_ARGUMENT');
  }
}

export class Agent37Api {
  readonly #key: string;

  constructor(apiKey?: string) {
    const key = apiKey?.trim();
    if (!key) throw new Agent37Error('No API key: pass apiKey or set AGENT37_API_KEY', 'INVALID_ARGUMENT');
    this.#key = key;
  }

  /**
   * One API call, sent again while that is safe. Two cases are resent:
   * - A lost answer (no answer, or an exec's 504). An exec carries a `name`,
   *   and Agent37 remembers a name while its command runs and for 5 minutes
   *   after: the same request returns that run's result (waiting while it
   *   runs) rather than running it again. A create with an `Idempotency-Key`
   *   returns the same instance. https://www.agent37.com/docs/agents-api/exec.md
   * - A refusal (`isRefusal`), with the waits in RETRY_WAITS_MS.
   */
  async #request(method: string, path: string, data?: object, signal?: AbortSignal, idempotencyKey?: string,
    retryRefusals = true): Promise<Answer> {
    const isExec = path.endsWith('/exec');
    const url = `${isExec ? EXEC_HOST : CONTROL_HOST}${path}`;
    // The two hosts take the same key in different headers.
    const headers: Record<string, string> = isExec ? { 'X-Agent37-Key': this.#key } : { Authorization: `Bearer ${this.#key}` };
    if (data) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const payload = data ? JSON.stringify(data) : undefined;
    // Agent37 answers an exec within 900 s (504 after that), everything else much sooner.
    const limitMs = isExec ? 915_000 : 180_000;
    const resendable = isExec || idempotencyKey !== undefined;
    const mayStillRun = isExec ? '. The command may still be running.' : '';

    let resent = 0;
    let refusals = 0;
    for (;;) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(limitMs);
      const answer = await roundTrip(url, method, headers, payload, signal ? AbortSignal.any([signal, timeout]) : timeout);
      if (answer === null) signal?.throwIfAborted();

      const lost = answer === null || (isExec && answer.status === 504);
      if (lost && resendable && resent < MAX_EXEC_REPLAYS) {
        resent++;
        await delay(1000, undefined, { signal });
        continue;
      }
      if (answer === null) throw new Agent37Error(`Agent37 ${method} ${path}: no answer (connection failed)${mayStillRun}`, 'CONNECTION_FAILED');
      if (answer.status >= 200 && answer.status < 300) return answer;

      const code = codeOf(answer.body);
      if (retryRefusals && isRefusal(answer.status, code) && refusals < RETRY_WAITS_MS.length) {
        await delay(RETRY_WAITS_MS[refusals++]!, undefined, { signal });
        continue;
      }
      throw new Agent37Error(
        `Agent37 ${method} ${path} failed (HTTP ${answer.status}, ${code})${answer.status === 504 ? mayStillRun : ''}`,
        'API_ERROR', { status: answer.status, code },
      );
    }
  }

  async #json<T>(method: string, path: string, data?: object, signal?: AbortSignal): Promise<T> {
    return (await this.#request(method, path, data, signal)).body as T;
  }

  // ---- instances: https://www.agent37.com/docs/agents-api/instances.md ----

  /** Create (`{ key, body }`, with `key` as the Idempotency-Key) or look up an instance: its id and status. */
  async instance(target: string | { key: string; body: object }): Promise<InstanceRef> {
    if (typeof target !== 'string') {
      return toRef((await this.#request('POST', '/instances', target.body, undefined, target.key)).body);
    }
    const ref = toRef((await this.#request('GET', `/instances/${target}`)).body);
    if (ref.id !== target) malformed();
    return ref;
  }

  /** The whole instance object. */
  async get(id: string, signal?: AbortSignal): Promise<InstanceInfo> {
    validateId(id);
    const body = await this.#json<InstanceInfo>('GET', `/instances/${id}`, undefined, signal);
    if (body.id !== id) malformed();
    return body;
  }

  /** Every instance in the workspace, newest first. Filter by `metadata` here: the API has no filter. */
  async list(filter: { metadata?: Record<string, string> } = {}, signal?: AbortSignal): Promise<InstanceInfo[]> {
    const { data } = await this.#json<{ data?: InstanceInfo[] }>('GET', '/instances', undefined, signal);
    if (!Array.isArray(data)) malformed();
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
    const ref = toRef((await this.#request('POST', `/instances/${id}/${action}`)).body);
    if (ref.id !== id) malformed();
    return ref.status;
  }

  /**
   * Pull the template's image again, or move to `template` (`name@revision`
   * pins or rolls back). Without `template`, a pinned instance stays on its
   * pin. A running instance is recreated: everything outside its disk
   * (`mount_path`) is reset and processes stop. A stopped one stays stopped
   * and uses the new image when it next starts.
   * https://www.agent37.com/docs/agents-api/instances/update.md
   */
  async update(id: string, template?: string): Promise<UpdateResult> {
    validateId(id);
    if (template !== undefined) checkTemplateRef(template);
    const body = await this.#json<UpdateResult>('POST', `/instances/${id}/update`, template ? { template } : {});
    if (body.id !== id || typeof body.status !== 'string') malformed();
    return body;
  }

  /**
   * Change CPU, memory (GB) or disk (GB, grow only). A CPU or memory change
   * recreates the container, so processes stop; growing only the disk
   * normally leaves them running. A move to another host can outlast the
   * request: it answers with status `updating`.
   * https://www.agent37.com/docs/agents-api/instances/resize.md
   */
  async resize(id: string, resources: { cpu?: number; memory?: number; disk?: number }): Promise<ResizeResult> {
    validateId(id);
    const body = await this.#json<ResizeResult>('POST', `/instances/${id}/resize`, resources);
    if (body.id !== id || typeof body.status !== 'string') malformed();
    return body;
  }

  /**
   * Copy an instance, disk and environment included, into a new one with its
   * own ID, URLs and budget. `body` takes create options to change (`name`,
   * `metadata`, `resources`, `auto_sleep`, …). https://www.agent37.com/docs/agents-api/instances/fork.md
   */
  async fork(id: string, body: object = {}): Promise<InstanceRef> {
    validateId(id);
    return toRef((await this.#request('POST', `/instances/${id}/fork`, body)).body);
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
   * Start an instance that sleeps or is stopped, and wait until it runs:
   * `maxSeconds` (default two minutes) at most. `status` is the one a create,
   * lookup or action just returned. A resize that moves hosts can take minutes
   * per 10 GB of disk, so `resize` waits longer.
   */
  async waitUntilRunning(id: string, status: string, signal?: AbortSignal, maxSeconds = 120): Promise<void> {
    const onTheWay = new Set(['provisioning', 'starting', 'waking', 'restarting', 'updating']);
    let state = status === 'sleeping' || status === 'stopped' ? await this.transition(id, 'start') : status;
    // Once a second at first, then less often on a long wait.
    const deadline = Date.now() + maxSeconds * 1000;
    for (let look = 0; onTheWay.has(state) && Date.now() < deadline; look++) {
      await delay(look < 60 ? 1000 : 5000, undefined, { signal });
      state = (await this.instance(id)).status;
    }
    if (state !== 'running') throw new Agent37Error(`Agent37 instance ${id} is ${state}`, 'START_FAILED');
  }

  /** Delete an instance and its disk. An instance that is already gone counts as deleted. */
  async delete(id: string): Promise<void> {
    validateId(id);
    let answer: Answer;
    try {
      answer = await this.#request('DELETE', `/instances/${id}`);
    } catch (error) {
      const gone = error instanceof Agent37Error && error.details?.status === 404 && error.details.code === 'not_found';
      if (gone) return;
      throw error;
    }
    if (answer.body.id !== id || answer.body.deleted !== true) malformed();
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
    let answer: Answer;
    try {
      answer = await this.#request('POST', `/instances/${id}/exec`, request, signal);
    } catch (error) {
      // A stopped instance (unlike a sleeping one) refuses exec with 400 before
      // running anything: start it and send the command again.
      if (!(error instanceof Agent37Error) || error.details?.status !== 400) throw error;
      const { status } = await this.instance(id);
      if (status !== 'stopped') throw error;
      await this.waitUntilRunning(id, status, signal);
      answer = await this.#request('POST', `/instances/${id}/exec`, request, signal);
    }
    const out = answer.body;
    const shaped = Number.isInteger(out.exit_code) && typeof out.stdout === 'string' &&
      typeof out.stderr === 'string' && typeof out.truncated === 'boolean';
    if (!shaped) malformed();
    if (out.truncated && !allowTruncated) {
      throw new Agent37Error('Agent37 truncated stdout or stderr at 512 KB. Redirect large output to a file.', 'OUTPUT_TRUNCATED');
    }
    return out as Output;
  }

  // ---- the instance's own address: https://www.agent37.com/docs/agents-api/urls.md ----

  /**
   * One HTTP request to a port of the instance through Agent37's edge,
   * `https://{id}-{port}.agent37.app`, with the API key (the edge checks it and
   * doesn't pass it in). Resolves with the answer's status, headers and body
   * as a stream, whatever the status. A connection lost before an answer, and
   * the edge's own "try again" refusals, are retried when `body` can be sent
   * again (no body, or a Buffer). A sleeping instance is woken by the request.
   * `baseUrl` replaces the address (a local server in tests).
   */
  async instanceRequest(id: string, port: number, request: {
    method: string; path: string; headers?: Record<string, string>; body?: Buffer;
    signal?: AbortSignal; idleMs?: number; baseUrl?: string;
  }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: import('node:stream').Readable }> {
    validateId(id);
    const url = `${request.baseUrl ?? `https://${id}-${port}.agent37.app`}${request.path}`;
    const transport = url.startsWith('http://') ? await import('node:http') : https;
    const headers: Record<string, string> = { ...request.headers };
    if (!request.baseUrl) headers['X-Agent37-Key'] = this.#key;
    if (request.body) headers['Content-Length'] = String(request.body.length);
    // A wake can hold the first byte for a while (Agent37 suggests at least three minutes);
    // after that this is the longest silence allowed.
    const idleMs = request.idleMs ?? 180_000;
    let drops = 0;
    let refusals = 0;
    for (;;) {
      request.signal?.throwIfAborted();
      const answer = await new Promise<import('node:http').IncomingMessage | null>(settle => {
        const req = transport.request(url, { method: request.method, headers, signal: request.signal }, settle);
        req.on('error', () => settle(null));
        req.setTimeout(idleMs, () => req.destroy());
        req.end(request.body);
      });
      if (answer === null) {
        request.signal?.throwIfAborted();
        if (drops++ < 2) { await delay(1000, undefined, { signal: request.signal }); continue; }
        throw new Agent37Error(`No answer from port ${port} of instance ${id} (connection failed)`, 'CONNECTION_FAILED');
      }
      const status = answer.statusCode ?? 0;
      if (status === 503 && refusals < RETRY_WAITS_MS.length) {
        // The edge refuses with try_again while the instance wakes or moves: read the small body to see.
        const text = await readText(answer, 4096);
        const code = codeOf(parseBody(text));
        if (isRefusal(status, code)) { await delay(RETRY_WAITS_MS[refusals++]!, undefined, { signal: request.signal }); continue; }
        const { Readable } = await import('node:stream');
        return { status, headers: answer.headers, body: Readable.from([text]) };
      }
      return { status, headers: answer.headers, body: answer };
    }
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
    if (typeof body.url !== 'string' || !body.url.startsWith('https://')) malformed();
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
      if (typeof body.url !== 'string') malformed();
      return { url: body.url };
    } catch (error) {
      // One URL per port: an existing entry (made by an earlier process) is reused as it is.
      if (!(error instanceof Agent37Error) || error.details?.code !== 'public_port_exists') throw error;
      const entry = (await this.publicPorts(id)).find(p => p.port === port);
      if (typeof entry?.url !== 'string') malformed();
      return { url: entry.url };
    }
  }

  async publicPorts(id: string, signal?: AbortSignal): Promise<InstanceInfo['public_ports']> {
    const body = await this.#json<Json>('GET', `/instances/${id}/public-ports`, undefined, signal);
    const list = Array.isArray(body.data) ? body.data : Array.isArray(body.public_ports) ? body.public_ports : null;
    if (!list) malformed();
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
  budget(id: string, signal?: AbortSignal): Promise<Budget> {
    return this.#json<Budget>('GET', `/instances/${id}/budget`, undefined, signal);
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
  instanceUsage(id: string, month?: string, signal?: AbortSignal): Promise<Json> {
    return this.#json<Json>('GET', `/instances/${id}/usage${month ? `?month=${encodeURIComponent(month)}` : ''}`, undefined, signal);
  }

  /** Everything the workspace spent, by day, instance and model, for up to 90 days (`YYYY-MM-DD`). */
  usage(window: { from?: string; to?: string } = {}, signal?: AbortSignal): Promise<Json> {
    const query = new URLSearchParams(Object.entries(window).filter(([, v]) => v) as Array<[string, string]>).toString();
    return this.#json<Json>('GET', `/usage${query ? `?${query}` : ''}`, undefined, signal);
  }

  /**
   * CPU, memory and disk use, sampled about once a minute on the host, with
   * the instance's limits: memory is the working set. Read from Agent37, not
   * from the instance, so it doesn't wake a sleeping one (only disk keeps
   * reporting while it sleeps). Memory is empty on `vm` and `performance`
   * instances. `hours` is 1-336. https://www.agent37.com/docs/agents-api/metrics.md
   */
  metrics(id: string, hours = 1, signal?: AbortSignal): Promise<Metrics> {
    validateId(id);
    return this.#json<Metrics>('GET', `/instances/${id}/metrics?hours=${Math.min(336, Math.max(1, Math.floor(hours)))}`, undefined, signal);
  }

  /** The wallet balance and the workspace's limits. */
  billing(signal?: AbortSignal): Promise<Json> {
    return this.#json<Json>('GET', '/billing', undefined, signal);
  }

  // ---- templates: https://www.agent37.com/docs/agents-api/templates.md ----

  /** System templates first, then your workspace's, by name. */
  async templates(signal?: AbortSignal): Promise<TemplateInfo[]> {
    const { data } = await this.#json<{ data?: TemplateInfo[] }>('GET', '/templates', undefined, signal);
    if (!Array.isArray(data)) malformed();
    return data;
  }

  /** One template with its revisions, or `null` if there is none by that name. */
  async template(name: string, signal?: AbortSignal): Promise<TemplateInfo | null> {
    checkName(name);
    try {
      return await this.#json<TemplateInfo>('GET', `/templates/${name}`, undefined, signal);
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
    let build: { id: string };
    for (let attempt = 0; ; attempt++) {
      const created = await this.#json<{ id?: string; upload_url?: string }>('POST', '/template-builds', {
        name, size_bytes: context.length,
        ...(options.defaultPort && { default_port: options.defaultPort }),
        ...(options.description && { description: options.description }),
      }, signal);
      if (typeof created.id !== 'string' || typeof created.upload_url !== 'string') malformed();
      const put = await fetch(created.upload_url, {
        method: 'PUT', body: new Uint8Array(context), headers: { 'Content-Type': 'application/gzip' }, signal,
      });
      if (!put.ok) throw new Agent37Error(`Template upload failed (HTTP ${put.status})`, 'API_ERROR', { status: put.status });
      try {
        await this.#request('POST', `/template-builds/${created.id}/start`, {}, signal, undefined, false);
        build = { id: created.id };
        break;
      } catch (error) {
        // A start that found no build machine leaves that build `failed`: the retry is a new build.
        const refused = error instanceof Agent37Error && isRefusal(Number(error.details?.status), String(error.details?.code));
        if (!refused || attempt >= 2) throw error;
        await delay(RETRY_WAITS_MS[attempt + 3]!, undefined, { signal });
      }
    }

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
    if (!template) malformed();
    return template;
  }
}
