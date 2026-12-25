// The kit's file server: a small program that runs ON the instance, listening
// on port 3737, so a backend can read and write files over plain HTTP instead
// of through exec (no base64, no 1 MB / 512 KB limits). Agent37's edge in front
// of every instance checks the API key and forwards https://{id}.agent37.app to
// this port; the server checks a per-request signature of its own (DECISIONS.md,
// "Signed requests"). Written from Agent37's documented /v1/files contract
// (https://www.agent37.com/docs/agents-api/files.md), phase 1 only:
//
//   GET /v1/files/kit                 who answers: { server, protocol, version, ready, authorized?, now }
//   PUT /v1/files/secret              set the secret { secret }: only one whose sha256 the default user
//                                     wrote to ~/.agent37-kit/file-claim just before
//   GET /v1/files/content?path=       a file's bytes
//   PUT /v1/files/content?path=&mode= write a file whole: temp file beside it, length and sha256 checked, renamed
//                                     (mode: 3 octal digits; an existing file keeps its own)
//   GET /v1/files/archive?path=&skip= a folder as .tar.gz; a failed archive breaks the connection
//
// It is kept as text, like EDIT_SCRIPT: the kit writes it to an instance
// (fileServer({ mode: 'install' }) in file-api.ts), and templates/builder/file-server.cjs
// is a generated copy for images (mode 'baked'). Plain JavaScript for Node 18.15 or newer,
// built-ins only, and no backticks or dollar-brace in it (it lives in a template literal).
//
// Settings (environment): KIT_FILES_PORT (3737), KIT_FILES_HOST (0.0.0.0),
// KIT_FILES_ROOT (/, every path must be inside it), KIT_FILES_SECRET_FILE
// (~/.agent37-kit/file-secret), KIT_FILES_MAX_UPLOAD (bytes, 4 GiB).

/** Bumped when the server changes; the client reads it from `GET /v1/files/kit`. */
export const FILE_SERVER_VERSION = '0.2.0';

/** The HTTP protocol version the client and server agree on. */
export const FILE_SERVER_PROTOCOL = 1;

export const FILE_SERVER = String.raw`#!/usr/bin/env node
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const VERSION = '` + FILE_SERVER_VERSION + String.raw`';
const PROTOCOL = ` + FILE_SERVER_PROTOCOL + String.raw`;
const HOME = os.homedir();
const PORT = Number(process.env.KIT_FILES_PORT || 3737);
const HOST = process.env.KIT_FILES_HOST || '0.0.0.0';
const ROOT = path.resolve(process.env.KIT_FILES_ROOT || '/');
const SECRET_FILE = process.env.KIT_FILES_SECRET_FILE || path.join(HOME, '.agent37-kit', 'file-secret');
const MAX_UPLOAD = Number(process.env.KIT_FILES_MAX_UPLOAD || 4 * 1024 ** 3);
// A signature is good for 5 minutes, plus a second per 64 KiB of an upload's declared length (an
// hour at most): Agent37's edge holds an upload until it has all of it, so a big one arrives late.
// A longer window gives nothing away: the body's sha256 is signed and its length is checked.
const WINDOW_SECONDS = 300;
const MAX_WINDOW_SECONDS = 3600;
// The server's own state (and the secret's folder, if it was moved) and Agent37's boot hooks:
// never read, written or archived over HTTP.
const PROTECTED = [path.join(HOME, '.agent37-kit'), path.join(HOME, '.agent37'), path.dirname(SECRET_FILE)];

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 18 || (major === 18 && minor < 15)) {
  process.stderr.write('agent37-kit file server: Node 18.15 or newer is needed, this is ' + process.version + '\n');
  process.exit(4);
}

class Refusal extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const refuse = (status, code, message) => { throw new Refusal(status, code, message); };

function send(res, status, body, headers) {
  const text = JSON.stringify(body);
  res.writeHead(status, Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' }, headers));
  res.end(text);
}

// ---- the secret and signatures ----

// The secret file holds { secret }. Cached until the file changes. Refused when others can read it
// or another user owns it.
//
// How a secret gets in: the secret itself never travels in an exec, because another Linux user can
// read a running exec's text in /proc. Only its sha256 does: the backend writes it to the claim
// file (in the default user's mode-700 folder, where no other user can write), then sends the
// secret over HTTPS, and the server takes it only if the hashes match. So nobody who can't write
// as the default user can set the secret, also while there is none yet.
const CLAIM_FILE = path.join(path.dirname(SECRET_FILE), 'file-claim');
// (Windows, where only the unit tests run the server, has no Unix modes or owners.)
const ownedAndPrivate = (st, mask) => process.platform === 'win32' || ((st.mode & mask) === 0 && st.uid === process.getuid());
let cached = null;
function readSecret() {
  let st;
  try { st = fs.statSync(SECRET_FILE); } catch { cached = null; return null; }
  const stamp = st.ino + ':' + st.size + ':' + st.mtimeMs;
  if (cached && cached.stamp === stamp) return cached.value;
  if (!ownedAndPrivate(st, 0o077)) {
    cached = { stamp, value: null, unsafe: true };
    return null;
  }
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')); } catch { /* unreadable: no secret */ }
  const ok = parsed && typeof parsed.secret === 'string' && parsed.secret.length >= 32;
  cached = { stamp, value: ok ? parsed.secret : null };
  return cached.value;
}

// The claimed hash. The claim stays until a secret matching it is stored, so a wrong secret
// (another user guessing, say) can't use it up.
async function readClaim() {
  let st;
  try { st = await fsp.stat(CLAIM_FILE); } catch { return null; }
  if (!ownedAndPrivate(st, 0o022)) return null;
  const claim = (await fsp.readFile(CLAIM_FILE, 'utf8').catch(() => '')).trim();
  return /^[0-9a-f]{64}$/.test(claim) ? claim : null;
}

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const sameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function writeSecret(secret) {
  const dir = path.dirname(SECRET_FILE);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
  const temp = SECRET_FILE + '.' + crypto.randomUUID();
  await fsp.writeFile(temp, JSON.stringify({ secret }), { mode: 0o600, flag: 'wx' });
  await fsp.rename(temp, SECRET_FILE);
}

function hmac(key, text) { return crypto.createHmac('sha256', key).update(text).digest('base64url'); }

// Authorization: Kit-HMAC ts=<unix seconds>, sig=<base64url>   (or the same value in Kit-Auth)
// sig = HMAC-SHA256(secret, "kit-req-v1\n" + METHOD + "\n" + path and query + "\n" + ts + "\n" + body sha256 or "-")
function checkSignature(req, secret) {
  const raw = String(req.headers['authorization'] || req.headers['kit-auth'] || '');
  const m = /^Kit-HMAC\s+ts=(\d{1,12}),\s*sig=([A-Za-z0-9_-]{43})$/.exec(raw.trim());
  if (!m) return 'missing';
  const ts = Number(m[1]);
  const canonical = ['kit-req-v1', req.method, req.url, m[1], String(req.headers['kit-content-sha256'] || '-')].join('\n');
  const want = Buffer.from(hmac(secret, canonical));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return 'wrong';
  // Only an upload gets longer: there the length is checked against the body, elsewhere nothing checks it.
  const declared = req.method === 'PUT' ? Number(req.headers['content-length']) || 0 : 0;
  const window = Math.min(MAX_WINDOW_SECONDS, WINDOW_SECONDS + Math.floor(declared / 65536));
  const age = Date.now() / 1000 - ts;
  if (age > window || -age > WINDOW_SECONDS) return 'expired';
  return 'ok';
}

// ---- paths ----

function inside(child, parent) { return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep); }

function requestedPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) refuse(400, 'validation_error', 'The path query parameter is required.');
  const expanded = raw === '~' ? HOME : raw.startsWith('~/') ? path.join(HOME, raw.slice(2)) : raw;
  if (!path.isAbsolute(expanded)) refuse(400, 'relative_path', 'The path must be absolute or start with ~.');
  return path.normalize(expanded);
}

function allowed(real) {
  if (!inside(real, ROOT)) refuse(403, 'outside_root', 'The path is outside ' + ROOT + '.');
  for (const p of PROTECTED) if (inside(real, p)) refuse(403, 'forbidden_path', 'This folder is not served.');
  return real;
}

// A path with every symlink resolved, also when its last folders don't exist yet: the deepest folder
// that exists is resolved and the rest appended. Checking an unresolved path would let a link in a
// folder above (app/link -> /etc) carry a write that creates app/link/new/x outside the root.
async function resolveExisting(p) {
  const rest = [];
  let current = p;
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

// The real file a write lands on: symlinks in the folders resolved, and a symlink at the end followed
// (also a dangling one, whose target is created), like fs.writeFile.
async function writeTarget(p) {
  let current = p;
  for (let hops = 0; hops < 40; hops++) {
    const full = path.join(await resolveExisting(path.dirname(current)), path.basename(current));
    let st = null;
    try { st = await fsp.lstat(full); } catch { /* new file */ }
    if (!st || !st.isSymbolicLink()) return full;
    current = path.resolve(path.dirname(full), await fsp.readlink(full));
  }
  refuse(400, 'validation_error', 'Too many symlinks.');
}

// ---- routes ----

async function routeKit(req, res, secret) {
  const body = { server: 'agent37-kit-files', protocol: PROTOCOL, version: VERSION, ready: Boolean(secret), now: Math.floor(Date.now() / 1000) };
  if (secret && (req.headers['authorization'] || req.headers['kit-auth'])) body.authorized = checkSignature(req, secret) === 'ok';
  send(res, 200, body);
}

// Set (or replace) the secret: only the one whose sha256 is in the claim file.
async function routeSecret(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 4096) refuse(413, 'too_large', 'Too large.'); chunks.push(chunk); }
  let body = null;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* checked below */ }
  if (!body || typeof body.secret !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(body.secret)) {
    refuse(400, 'validation_error', 'Send { secret: 32-128 base64url characters }.');
  }
  const hash = sha256(body.secret);
  // The secret already in place: a resend after a lost answer, so answer as the first time.
  const current = readSecret();
  if (current && sameHash(sha256(current), hash)) return send(res, 200, { ready: true });
  const claim = await readClaim();
  if (!claim || !sameHash(claim, hash)) {
    refuse(403, 'kit_unclaimed', 'Write the sha256 of this secret to the claim file as the default user first.');
  }
  // Stored first, then the claim removed: a crash in between leaves a claim that the same secret can use again.
  await writeSecret(body.secret);
  await fsp.rm(CLAIM_FILE, { force: true });
  send(res, 200, { ready: true });
}

async function routeRead(req, res, url) {
  const real = allowed(await fsp.realpath(requestedPath(url.searchParams.get('path'))).catch(() => refuse(404, 'file_not_found', 'No such file.')));
  const handle = await fsp.open(real, 'r').catch(() => refuse(404, 'file_not_found', 'No such file.'));
  try {
    const st = await handle.stat();
    if (st.isDirectory()) refuse(400, 'is_directory', 'This path is a folder.');
    if (!st.isFile()) refuse(400, 'validation_error', 'Not a regular file.');
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': st.size, 'x-content-type-options': 'nosniff',
      'cache-control': 'no-store', 'kit-mode': (st.mode & 0o7777).toString(8), 'kit-modified': String(st.mtimeMs),
    });
    // Only the bytes promised in content-length: a file growing meanwhile can't overrun the answer.
    if (st.size === 0) res.end();
    else await pipeline(handle.createReadStream({ start: 0, end: st.size - 1, highWaterMark: 1024 * 1024 }), res);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function routeWrite(req, res, url) {
  const wantHash = String(req.headers['kit-content-sha256'] || '');
  if (!/^[0-9a-f]{64}$/.test(wantHash)) refuse(400, 'validation_error', 'Kit-Content-SHA256 (hex sha256 of the body) is required.');
  const modeText = url.searchParams.get('mode');
  // Three digits: permission bits only, never setuid, setgid or sticky.
  if (modeText !== null && !/^[0-7]{3}$/.test(modeText)) refuse(400, 'validation_error', 'mode is 3 octal digits, like 644 or 755.');
  const length = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
  if (length !== null && length > MAX_UPLOAD) refuse(413, 'too_large', 'The file is larger than this server accepts.');

  const target = allowed(await writeTarget(requestedPath(url.searchParams.get('path'))));
  const existing = await fsp.stat(target).catch(() => null);
  if (existing && existing.isDirectory()) refuse(400, 'is_directory', 'This path is a folder.');
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true, mode: 0o755 });
  if (length !== null && typeof fs.statfs === 'function') {
    const disk = await new Promise(done => fs.statfs(dir, (e, s) => done(e ? null : s)));
    if (disk && length > disk.bavail * disk.bsize) refuse(507, 'no_space', 'Not enough free disk space.');
  }

  // The new bytes go to a hidden file beside the target, created exclusively (a planted link can't
  // redirect it), and replace the target in one rename only when they all arrived intact.
  const temp = path.join(dir, '.agent37-' + crypto.randomUUID());
  const handle = await fsp.open(temp, 'wx', 0o600);
  let published = false;
  try {
    // Each chunk is hashed and written before the next is read, so a slow disk slows the upload down.
    const hash = crypto.createHash('sha256');
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > MAX_UPLOAD) refuse(413, 'too_large', 'The file is larger than this server accepts.');
      hash.update(chunk);
      await handle.write(chunk);
    }
    if (length !== null && received !== length) refuse(400, 'incomplete', 'The body was shorter than Content-Length; nothing was changed.');
    if (hash.digest('hex') !== wantHash) refuse(400, 'hash_mismatch', 'The body does not match Kit-Content-SHA256; nothing was changed.');
    await handle.sync();
    const mode = modeText !== null ? parseInt(modeText, 8) : existing ? existing.mode & 0o7777 : 0o644;
    await handle.chmod(mode);
    await handle.close();
    await fsp.rename(temp, target);
    published = true;
    const st = await fsp.stat(target);
    send(res, existing ? 200 : 201, { path: target, size: st.size, mode: (st.mode & 0o7777).toString(8), modified: st.mtimeMs });
  } finally {
    if (!published) {
      await handle.close().catch(() => {});
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  }
}

async function routeArchive(req, res, url) {
  const real = allowed(await fsp.realpath(requestedPath(url.searchParams.get('path'))).catch(() => refuse(404, 'file_not_found', 'No such folder.')));
  const st = await fsp.stat(real);
  if (!st.isDirectory()) refuse(400, 'not_a_directory', 'This path is not a folder.');
  const skipParam = url.searchParams.get('skip');
  const skip = (skipParam === null ? 'node_modules,.git' : skipParam).split(',').filter(Boolean);
  const hidden = url.searchParams.get('hidden') !== 'false';
  const args = ['-czf', '-', '--exclude=.agent37', '--exclude=.agent37-*'];
  for (const name of skip) args.push('--exclude=' + name);
  if (!hidden) args.push('--exclude=.[!.]*');
  const parent = path.dirname(real);
  // A protected folder inside the archived one by another name (a moved secret file): left out by its path.
  for (const p of PROTECTED) if (p !== real && inside(p, real)) args.push('--exclude=' + path.relative(parent, p));
  args.push('-C', parent, '--', real === parent ? '.' : path.basename(real));
  res.writeHead(200, {
    'content-type': 'application/gzip', 'cache-control': 'no-store',
    'content-disposition': 'attachment; filename="' + (path.basename(real).replace(/[^A-Za-z0-9._-]/g, '') || 'archive') + '.tar.gz"',
  });
  res.flushHeaders(); // headers before the first byte, so a slow start can't trip a proxy's header timeout
  const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  res.on('close', () => { if (tar.exitCode === null) tar.kill('SIGKILL'); });
  tar.stdout.pipe(res, { end: false });
  await new Promise(done => {
    let settled = false;
    const finish = whole => {
      if (settled) return;
      settled = true;
      // 0, or 1 ("a file changed as we read it", normal in a live project), is a whole archive.
      // Anything else: break the connection, so a cut archive never looks complete.
      if (whole) res.end(); else res.destroy();
      done();
    };
    // tar missing or not startable: only this answer fails, not the server.
    tar.on('error', () => finish(false));
    tar.on('close', code => finish(code === 0 || code === 1));
  });
}

// ---- the server ----

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const secret = readSecret();
    if (url.pathname === '/v1/files/kit' && req.method === 'GET') return await routeKit(req, res, secret);
    if (url.pathname === '/v1/files/secret' && req.method === 'PUT') return await routeSecret(req, res);
    if (!secret) refuse(503, 'kit_not_ready', cached && cached.unsafe ? 'The secret file is readable by others.' : 'This instance has no file secret yet.');
    const verdict = checkSignature(req, secret);
    if (verdict !== 'ok') refuse(401, 'kit_unauthorized', verdict === 'expired' ? 'The signature has expired.' : 'The request is not signed with this instance\'s secret.');
    if (url.pathname === '/v1/files/content' && req.method === 'GET') return await routeRead(req, res, url);
    if (url.pathname === '/v1/files/content' && req.method === 'PUT') return await routeWrite(req, res, url);
    if (url.pathname === '/v1/files/archive' && req.method === 'GET') return await routeArchive(req, res, url);
    refuse(404, 'not_found', 'No route for ' + req.method + ' ' + url.pathname + '.');
  } catch (error) {
    // The client went away (a dropped upload): nothing to answer, and nothing went wrong here.
    if (res.headersSent || !res.socket || res.socket.destroyed || (error && (error.code === 'ECONNRESET' || error.message === 'aborted'))) { res.destroy(); return; }
    if (error instanceof Refusal) return send(res, error.status, { error: { code: error.code, message: error.message } });
    if (error && error.code === 'ENOENT') return send(res, 404, { error: { code: 'file_not_found', message: 'No such file or folder.' } });
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) return send(res, 403, { error: { code: 'permission_denied', message: 'Permission denied.' } });
    if (error && error.code === 'ENOSPC') return send(res, 507, { error: { code: 'no_space', message: 'The disk is full.' } });
    if (error && error.code === 'ERR_STREAM_PREMATURE_CLOSE') { res.destroy(); return; }
    process.stderr.write('agent37-kit file server: ' + (error && error.stack || error) + '\n');
    send(res, 500, { error: { code: 'internal_error', message: 'Something went wrong.' } });
  }
});
server.requestTimeout = 0;      // an upload can take longer than Node's default of 5 minutes
server.headersTimeout = 60000;
server.keepAliveTimeout = 75000;
server.on('error', error => {
  process.stderr.write('agent37-kit file server: ' + error.message + '\n');
  process.exit(error.code === 'EADDRINUSE' ? 3 : 2);
});
server.listen(PORT, HOST, () => process.stdout.write('agent37-kit file server ' + VERSION + ' on ' + HOST + ':' + PORT + ', root ' + ROOT + '\n'));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(); setTimeout(() => process.exit(0), 5000).unref(); });
`;
