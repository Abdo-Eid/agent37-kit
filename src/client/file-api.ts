// The kit's file server (file-server.ts) as an add-on for Agent37Instance: it
// listens on port 3737 of an instance, and the instance uses it for whole-file
// reads and writes and folder downloads once it answers, with exec as the
// fallback. Leave this file and file-server.ts out of a copy that doesn't use
// it. See DECISIONS.md, "The file API".
//
//   const box = await Agent37Instance.create({ files: fileServer({ mode: 'install' }) });
//   await fileServerOf(box).status();   // what answers on 3737
import { createHash, createHmac } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Agent37Error } from '../errors.js';
import type { Agent37Instance, DownloadOptions, FileTransport } from '../instance.js';
import { readText, type Agent37Api } from './api.js';
import { FILE_SERVER, FILE_SERVER_PROTOCOL, FILE_SERVER_VERSION } from './file-server.js';

/** The port the file server listens on (Agent37's instance API port). */
export const FILE_API_PORT = 3737;

/** The process name `mode: 'install'` runs the file server under. */
export const FILE_SERVER_PROCESS = 'agent37-files';

/**
 * The per-instance secret, computed by your backend from one master secret so
 * nothing has to be stored per instance: base64url HMAC-SHA256 of the
 * instance ID. Keep `master` on your server only.
 */
export function deriveFileSecret(master: string, instanceId: string): string {
  if (typeof master !== 'string' || master.length < 16) throw new Agent37Error('The file API master secret must be at least 16 characters', 'INVALID_ARGUMENT');
  return 'a37kf_' + createHmac('sha256', master).update(`agent37-kit-files/v1/${instanceId}`).digest('base64url');
}

/**
 * The `Authorization` value for one request: an HMAC of the method, the path
 * with its query, the time, and the body's sha256. The server refuses it after
 * 5 minutes (longer for a big upload, which the edge holds until it has all of
 * it); it only ever authorizes that same request.
 */
export function signRequest(secret: string, method: string, pathAndQuery: string, bodySha256?: string, now = Date.now()): string {
  const ts = String(Math.floor(now / 1000));
  const canonical = ['kit-req-v1', method, pathAndQuery, ts, bodySha256 ?? '-'].join('\n');
  return `Kit-HMAC ts=${ts}, sig=${createHmac('sha256', secret).update(canonical).digest('base64url')}`;
}

/**
 * The exec that claims a secret: its sha256 into `~/.agent37-kit/file-claim`,
 * in a folder only the default user can write. The hash may show in /proc
 * while the exec runs; it doesn't reveal the secret. Run it as the default user.
 */
export function claimScript(secret: string): string {
  const hash = createHash('sha256').update(secret).digest('hex');
  return `D="$HOME/.agent37-kit"; mkdir -p "$D" && chmod 700 "$D" && umask 077 && ` +
    `printf %s ${hash} > "$D/file-claim.new" && mv -f "$D/file-claim.new" "$D/file-claim"`;
}

/** Who answers on port 3737. */
export type FileApiState =
  | { state: 'ready'; version: string }
  /** Our server, without this instance's secret yet (or with another instance's, after a fork): `FileServer.setup()` fixes it. */
  | { state: 'not_ready'; version: string }
  /** Agent37's gateway (an agent image): the kit doesn't use it. */
  | { state: 'gateway' }
  /** Nothing answers, or not our server. */
  | { state: 'absent' };

/** Answers that mean "use exec for this one", not "this operation failed". */
const UNAVAILABLE = new Set(['kit_not_ready', 'kit_unauthorized', 'container_unreachable']);

export class FileApiClient {
  constructor(
    private readonly api: Agent37Api,
    private readonly id: string,
    private readonly secretFor: (instanceId: string) => Promise<string>,
    private readonly baseUrl?: string,
  ) {}

  async #send(method: string, pathAndQuery: string, options: { body?: Buffer; signed?: boolean; signal?: AbortSignal } = {}) {
    const headers: Record<string, string> = {};
    if (options.signed !== false) {
      const secret = await this.secretFor(this.id);
      const hash = options.body ? createHash('sha256').update(options.body).digest('hex') : undefined;
      if (hash) headers['Kit-Content-SHA256'] = hash;
      headers['Authorization'] = signRequest(secret, method, pathAndQuery, hash);
    }
    if (options.body) headers['Content-Type'] = 'application/octet-stream';
    return this.api.instanceRequest(this.id, FILE_API_PORT, {
      method, path: pathAndQuery, headers, body: options.body, signal: options.signal, baseUrl: this.baseUrl,
    });
  }

  /** Read a JSON answer; a non-2xx becomes an Agent37Error with `details.status` and `details.code`. */
  async #json<T>(answer: { status: number; body: Readable }, what: string): Promise<T> {
    const text = await readText(answer.body);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text); } catch { /* not JSON: an edge page */ }
    if (answer.status >= 200 && answer.status < 300) return body as T;
    throw fileError(answer.status, body, what);
  }

  /** Ask who answers on 3737, signed, so the answer also says whether our secret is the one there. */
  async probe(signal?: AbortSignal): Promise<FileApiState> {
    let answer;
    try {
      answer = await this.#send('GET', '/v1/files/kit', { signal });
    } catch (error) {
      if (error instanceof Agent37Error && error.code === 'CONNECTION_FAILED') return { state: 'absent' };
      throw error;
    }
    const text = await readText(answer.body, 64 * 1024);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    if (answer.status === 200 && body.server === 'agent37-kit-files' && body.protocol === FILE_SERVER_PROTOCOL) {
      const version = String(body.version);
      if (body.ready === true && body.authorized === true) return { state: 'ready', version };
      return { state: 'not_ready', version };
    }
    // Agent37's gateway answers unknown routes with a JSON 404 of its own.
    if (answer.status === 404 && body.error) return { state: 'gateway' };
    return { state: 'absent' };
  }

  /**
   * Send the server this instance's secret. It takes it only if the default
   * user wrote the secret's sha256 to the claim file just before
   * (`claimScript`), so no other user in the instance can set one.
   */
  async provision(signal?: AbortSignal): Promise<void> {
    const body = Buffer.from(JSON.stringify({ secret: await this.secretFor(this.id) }));
    const answer = await this.#send('PUT', '/v1/files/secret', { body, signed: false, signal });
    await this.#json(answer, 'set the file secret');
  }

  async read(path: string, signal?: AbortSignal): Promise<Buffer> {
    const answer = await this.#send('GET', `/v1/files/content?path=${encodeURIComponent(path)}`, { signal });
    if (answer.status !== 200) return this.#json<never>(answer, `read ${path}`);
    const parts: Buffer[] = [];
    try {
      for await (const part of answer.body) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
    } catch (error) {
      // Cut off on the way (not by the caller): the same as no answer, so the read goes through exec.
      if (signal?.aborted) throw error;
      throw new Agent37Error(`Reading ${path} was cut off`, 'CONNECTION_FAILED');
    }
    const content = Buffer.concat(parts);
    const length = Number(answer.headers['content-length']);
    if (Number.isFinite(length) && content.length !== length) throw new Agent37Error(`Reading ${path} was cut off`, 'CONNECTION_FAILED');
    return content;
  }

  /** `created`: the server answered 201, so the file is new (200 means it replaced one). */
  async write(path: string, content: Buffer, signal?: AbortSignal): Promise<{ path: string; size: number; mode: string; modified: number; created: boolean }> {
    const answer = await this.#send('PUT', `/v1/files/content?path=${encodeURIComponent(path)}`, { body: content, signal });
    const body = await this.#json<{ path: string; size: number; mode: string; modified: number }>(answer, `write ${path}`);
    return { ...body, created: answer.status === 201 };
  }

  /** A folder as a streamed `.tar.gz`. A cut archive ends with an error, never as a clean end. */
  async archive(dir: string, options: { skip?: string[]; includeHidden?: boolean; signal?: AbortSignal } = {}): Promise<Readable> {
    const query = new URLSearchParams({ path: dir });
    if (options.skip) query.set('skip', options.skip.join(','));
    if (options.includeHidden === false) query.set('hidden', 'false');
    const answer = await this.#send('GET', `/v1/files/archive?${query}`, { signal: options.signal });
    if (answer.status !== 200) return this.#json<never>(answer, `download ${dir}`);
    return answer.body;
  }
}

/**
 * Whether the server refused a path outside its root (`KIT_FILES_ROOT`, `/home/node` in
 * templates/builder). The server is fine; exec can reach that path.
 */
export function isOutsideRoot(error: unknown): boolean {
  return error instanceof Agent37Error && error.details?.code === 'outside_root';
}

/** Whether an error from the file API means "fall back to exec" rather than a real failure. */
export function isUnavailable(error: unknown): boolean {
  if (!(error instanceof Agent37Error)) return false;
  if (error.code === 'CONNECTION_FAILED') return true;
  const status = error.details?.status;
  return status === 502 || UNAVAILABLE.has(String(error.details?.code));
}

function fileError(status: number, body: Record<string, unknown>, what: string): Agent37Error {
  const error = body.error && typeof body.error === 'object' ? body.error as Record<string, unknown> : { code: body.error };
  const code = typeof error.code === 'string' ? error.code : 'unknown';
  const message = typeof error.message === 'string' ? error.message : '';
  const kind = code === 'file_not_found' ? 'NOT_FOUND' : code === 'is_directory' ? 'IS_DIRECTORY'
    : status === 401 || status === 502 || code === 'kit_not_ready' ? 'API_ERROR'
    : what.startsWith('write') ? 'WRITE_FAILED' : 'READ_FAILED';
  return new Agent37Error(`Could not ${what} (HTTP ${status}, ${code})${message ? `: ${message}` : ''}`, kind, { status, code });
}

// ---- the add-on ----

export interface FileServerOptions {
  /**
   * - `baked`: the image runs the server (templates/builder); setup only gives it its secret.
   * - `install`: setup writes the server to the instance and starts it as a
   *   process that restarts on boot (again when the kit has a newer version).
   */
  mode: 'baked' | 'install';
  /** The secret for an instance ID. Default: `deriveFileSecret` with AGENT37_KIT_FILE_MASTER, so nothing is stored per instance. */
  secret?: (instanceId: string) => string | Promise<string>;
  /** Tests only: the server's address instead of `https://{id}-3737.agent37.app`. */
  url?: string;
}

/**
 * The kit's file server as an instance's `files`:
 * `Agent37Instance.create({ files: fileServer({ mode: 'install' }) })`. Checks
 * the options now, so a missing secret fails before any instance is made.
 */
export function fileServer(options: FileServerOptions): (instance: Agent37Instance) => FileServer {
  if (options?.mode !== 'baked' && options?.mode !== 'install') {
    throw new Agent37Error("fileServer needs mode 'baked' or 'install'", 'INVALID_ARGUMENT');
  }
  const master = process.env.AGENT37_KIT_FILE_MASTER;
  if (!options.secret && !master) {
    throw new Agent37Error('fileServer needs secret, or AGENT37_KIT_FILE_MASTER in the environment', 'INVALID_ARGUMENT');
  }
  const secret = options.secret ?? ((instanceId: string) => deriveFileSecret(master!, instanceId));
  return instance => new FileServer(instance, options.mode, secret, options.url);
}

/** The kit's file server behind `instance.files`, for `setup()` and `status()`. Throws when the instance has none. */
export function fileServerOf(instance: Agent37Instance): FileServer {
  if (instance.files instanceof FileServer) return instance.files;
  throw new Agent37Error('This instance has no file server: create it with files: fileServer(…)', 'INVALID_ARGUMENT');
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

/**
 * The file server behind one instance object (see `fileServer`). Reach it as
 * `box.files` for `setup()` and `status()`. One signed look at the port decides
 * whether calls go over HTTP; "absent" is looked at again after a minute.
 */
export class FileServer implements FileTransport {
  #client?: Promise<FileApiClient>;
  #probing?: Promise<FileApiState>;
  /** What the last look at port 3737 found, and when (ms). */
  #state?: { state: FileApiState; at: number };

  constructor(
    readonly instance: Agent37Instance,
    readonly mode: 'baked' | 'install',
    private readonly secretFor: (instanceId: string) => string | Promise<string>,
    private readonly url?: string,
  ) {}

  async read(path: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    const client = await this.#ready(signal);
    if (!client) return undefined;
    try {
      return await client.read(path, signal);
    } catch (error) {
      return this.#failed(error);
    }
  }

  async write(path: string, content: Buffer, signal?: AbortSignal): Promise<'created' | 'replaced' | false> {
    const client = await this.#ready(signal);
    if (!client) return false;
    try {
      return (await client.write(path, content, signal)).created ? 'created' : 'replaced';
    } catch (error) {
      this.#failed(error);
      return false;
    }
  }

  async archive(dir: string, options: DownloadOptions): Promise<Readable | undefined> {
    const client = await this.#ready(options.signal);
    if (!client) return undefined;
    try {
      return await client.archive(dir, options);
    } catch (error) {
      return this.#failed(error);
    }
  }

  /**
   * Make the server usable: in `install` mode, write it to `~/.agent37-kit/`
   * and start it (once, and again when the kit has a newer version); then give
   * it this instance's secret. `create()` and `fork()` call this; call it
   * yourself for an instance made before. Returns what answers on 3737.
   *
   * The secret goes in in two halves and never through exec, whose text
   * another Linux user can read in /proc while it runs: one exec writes its
   * sha256 to a file in the default user's private folder, then the secret
   * goes over HTTPS and the server takes it only if it matches. A fork (which
   * starts with its parent's secret) and a new master go the same way.
   */
  async setup(signal?: AbortSignal): Promise<FileApiState> {
    // The server runs as the default user, whose files it serves and whose folder holds its secret.
    if (this.instance.user === 'root') throw new Agent37Error('The file server needs the default user, not root', 'INVALID_ARGUMENT');
    const client = await this.#getClient();
    let state = await client.probe(signal);
    const outdated = (state.state === 'ready' || state.state === 'not_ready') && state.version !== FILE_SERVER_VERSION;
    if (this.mode === 'install' && (state.state === 'absent' || outdated)) {
      await this.#install(signal);
      state = await client.probe(signal);
    }
    if (state.state === 'not_ready') {
      const claimed = await this.#exec(claimScript(await this.secretFor(await this.instance.id())), signal);
      if (claimed.exit_code !== 0) throw new Agent37Error(claimed.stderr.trim() || 'Could not claim the file secret', 'WRITE_FAILED');
      await client.provision(signal);
      state = await client.probe(signal);
    }
    this.#state = { state, at: Date.now() };
    return state;
  }

  /** What answers on port 3737 now: our server ready, ours without the secret, Agent37's gateway, or nothing. */
  async status(signal?: AbortSignal): Promise<FileApiState> {
    const state = await (await this.#getClient()).probe(signal);
    this.#state = { state, at: Date.now() };
    return state;
  }

  #getClient(): Promise<FileApiClient> {
    return this.#client ??= this.instance.id().then(id =>
      new FileApiClient(this.instance.api, id, async instanceId => this.secretFor(instanceId), this.url));
  }

  /** One raw exec as the instance's user, without a `cd` into a folder that may not exist yet. */
  async #exec(command: string, signal?: AbortSignal) {
    return this.instance.api.exec(await this.instance.id(), command, { signal, user: this.instance.user });
  }

  /** The client when the server answered as ours with our secret, else null (use exec). One look per minute at most. */
  async #ready(signal?: AbortSignal): Promise<FileApiClient | null> {
    if (this.instance.user === 'root') return null;
    const known = this.#state;
    if (known?.state.state === 'ready') return this.#getClient();
    if (known?.state.state === 'gateway') return null;
    if (known && Date.now() - known.at < 60_000) return null;
    // One look shared by every call that needs it (writeFiles starts six at once). It runs without
    // any one caller's signal, so a cancelled call doesn't record the server as absent; each
    // caller still stops waiting on its own signal.
    this.#probing ??= this.#getClient()
      .then(client => client.probe())
      .catch((): FileApiState => ({ state: 'absent' }))
      .then(state => { this.#state = { state, at: Date.now() }; return state; })
      .finally(() => { this.#probing = undefined; });
    const state = await untilAborted(this.#probing, signal);
    return state.state === 'ready' ? this.#getClient() : null;
  }

  /**
   * After a call failed: answer "use exec" (undefined), or throw a real
   * failure. A path outside the server's root goes through exec and leaves the
   * server in use; an unavailable server is set aside for a minute.
   */
  #failed(error: unknown): undefined {
    if (isOutsideRoot(error)) return undefined;
    if (!isUnavailable(error)) throw error;
    this.#state = { state: { state: 'absent' }, at: Date.now() };
    return undefined;
  }

  async #install(signal?: AbortSignal): Promise<void> {
    const write = await this.#exec([
      `node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>18||(a===18&&b>=15)?0:40)' ` +
        `|| { echo "The file server needs Node 18.15 or newer." >&2; exit 40; }`,
      'D="$HOME/.agent37-kit"; mkdir -p "$D" && chmod 700 "$D"',
      `printf %s '${Buffer.from(FILE_SERVER, 'utf8').toString('base64')}' | base64 -d > "$D/file-server.cjs.new"`,
      'mv -f "$D/file-server.cjs.new" "$D/file-server.cjs"',
    ].join('\n'), signal);
    if (write.exit_code !== 0) throw new Agent37Error(write.stderr.trim() || 'Could not write the file server', 'PROCESS_FAILED');
    // Again after a crash; every 30 s while the port is taken (3); never for bad settings (2) or an old Node (4).
    await this.instance.startProcess(FILE_SERVER_PROCESS,
      'while :; do node "$HOME/.agent37-kit/file-server.cjs"; c=$?; case $c in 2|4) exit $c ;; 3) sleep 30 ;; *) sleep 1 ;; esac; done',
      { cwd: '/', port: FILE_API_PORT, restartOnBoot: true });
  }
}
