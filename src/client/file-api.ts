// The client for the kit's file server (file-server.ts), which listens on port
// 3737 of an instance. Agent37Instance uses it for whole-file reads and writes
// and folder downloads once the server answers, and falls back to exec
// otherwise. See DECISIONS.md, "The file API".
import { createHash, createHmac } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Agent37Error } from '../errors.js';
import { readText, type Agent37Api } from './api.js';
import { FILE_SERVER_PROTOCOL } from './file-server.js';

/** The port the file server listens on (Agent37's instance API port). */
export const FILE_API_PORT = 3737;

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
  /** Our server, without this instance's secret yet (or with another instance's, after a fork): `setupFileApi()` fixes it. */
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

  async write(path: string, content: Buffer, signal?: AbortSignal): Promise<{ path: string; size: number; mode: string; modified: number }> {
    const answer = await this.#send('PUT', `/v1/files/content?path=${encodeURIComponent(path)}`, { body: content, signal });
    return this.#json(answer, `write ${path}`);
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
