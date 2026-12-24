// The file server (run locally from its text) and the client in Agent37Instance.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent37Api, Agent37Instance, FILE_SERVER, deriveFileSecret, signRequest } from '../dist/index.js';
import { mock, output } from './mock.mjs';

const master = 'unit-test-master-secret';
const unix = process.platform !== 'win32';

test('the template copy of the file server is the generated text', () => {
  assert.equal(readFileSync(new URL('../templates/builder/file-server.cjs', import.meta.url), 'utf8'), FILE_SERVER);
  assert.doesNotMatch(FILE_SERVER, /`/, 'no backticks: it lives in a template literal');
});

test('secrets are derived per instance, and a signature covers method, path, time and body', () => {
  const a = deriveFileSecret(master, 'aaaaaaaaaa');
  assert.equal(a, deriveFileSecret(master, 'aaaaaaaaaa'));
  assert.notEqual(a, deriveFileSecret(master, 'bbbbbbbbbb'));
  assert.match(a, /^a37kf_[A-Za-z0-9_-]{43}$/);
  assert.throws(() => deriveFileSecret('short', 'aaaaaaaaaa'), { code: 'INVALID_ARGUMENT' });
  const at = 1_800_000_000_000;
  assert.match(signRequest(a, 'GET', '/v1/files/kit', undefined, at), /^Kit-HMAC ts=1800000000, sig=[A-Za-z0-9_-]{43}$/);
  assert.notEqual(signRequest(a, 'GET', '/x', undefined, at), signRequest(a, 'PUT', '/x', undefined, at));
  assert.notEqual(signRequest(a, 'PUT', '/x', 'aa', at), signRequest(a, 'PUT', '/x', 'bb', at));
  assert.throws(() => new Agent37Instance({ api: new Agent37Api('k'), id: 'aaaaaaaaaa', fileApi: 'baked' }), { code: 'INVALID_ARGUMENT' });
});

// The server takes Linux paths. On Windows the folder goes on the current drive's root, so a
// "/kit-files-…" path means the same folder to the server and to these asserts.
function scratch() {
  const dir = unix ? mkdtempSync(join(tmpdir(), 'kit-files-')) : mkdtempSync(join(parse(process.cwd()).root, 'kit-files-'));
  const remote = unix ? dir : '/' + dir.slice(parse(dir).root.length).replaceAll('\\', '/');
  return { dir, remote: (...parts) => [remote, ...parts].join('/') };
}

async function startServer(t) {
  const { dir, remote } = scratch();
  const port = 20000 + Math.floor(Math.random() * 20000);
  writeFileSync(join(dir, 'file-server.cjs'), FILE_SERVER);
  const home = join(dir, 'home');
  const child = spawn(process.execPath, [join(dir, 'file-server.cjs')], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      KIT_FILES_PORT: String(port), KIT_FILES_HOST: '127.0.0.1', KIT_FILES_SECRET_FILE: join(dir, 'state', 'file-secret'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 50; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/v1/files/kit`).then(() => true, () => false);
    if (up) return { dir, remote, url: `http://127.0.0.1:${port}`, errors: () => errors };
    await delay(100);
  }
  throw new Error(`file server did not start: ${errors}`);
}

const boxFor = (url, id) => new Agent37Instance({
  api: new Agent37Api('unit-test-only'), id, fileApi: 'baked', fileApiUrl: url,
  fileSecret: instanceId => deriveFileSecret(master, instanceId),
});

// What the claim exec does on an instance, done here (the exec itself is mocked).
function claim(server, secret) {
  mkdirSync(join(server.dir, 'state'), { recursive: true });
  writeFileSync(join(server.dir, 'state', 'file-claim'), createHash('sha256').update(secret).digest('hex'), { mode: 0o600 });
}

async function setUp(server, id) {
  claim(server, deriveFileSecret(master, id));
  return boxFor(server.url, id).setupFileApi();
}

// A raw signed request, to test what the client never sends.
function raw(url, method, path, { body, secret, hash, sendBytes } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (secret) headers.Authorization = signRequest(secret, method, path, hash);
    if (hash) headers['Kit-Content-SHA256'] = hash;
    if (body) headers['Content-Length'] = String(body.length);
    const req = http.request(`${url}${path}`, { method, headers }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => {
        let body = text;
        try { body = JSON.parse(text); } catch { /* file content, not JSON */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    if (sendBytes !== undefined) {
      req.write(body.subarray(0, sendBytes));
      setTimeout(() => { req.destroy(); resolve({ status: 'cut' }); }, 200);
    } else req.end(body);
  });
}

test('the file server takes its secret once, then serves signed reads and whole writes', async t => {
  const server = await startServer(t);
  const box = boxFor(server.url, 'aaaaaaaaaa');
  const file = join(server.dir, 'site', 'index.html');
  const remote = server.remote('site', 'index.html');

  const calls = mock(t, output);
  assert.deepEqual(await box.fileApiStatus(), { state: 'not_ready', version: '0.1.0' });
  claim(server, deriveFileSecret(master, 'aaaaaaaaaa'));
  assert.deepEqual(await box.setupFileApi(), { state: 'ready', version: '0.1.0' });
  assert.match(calls[0].body.command, /file-claim/, 'one exec writes the claim');
  assert.ok(!calls[0].body.command.includes(deriveFileSecret(master, 'aaaaaaaaaa')), 'the secret itself is never in an exec');
  assert.equal(existsSync(join(server.dir, 'state', 'file-claim')), false, 'a claim is used up');
  if (unix) assert.equal(statSync(join(server.dir, 'state', 'file-secret')).mode & 0o777, 0o600);

  await box.writeFile(remote, '<h1>Hello</h1>');
  assert.equal(readFileSync(file, 'utf8'), '<h1>Hello</h1>');
  assert.equal(await box.readFile(remote, 'utf8'), '<h1>Hello</h1>');
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  await box.writeFile(server.remote('big.bin'), big);
  assert.ok((await box.readFile(server.remote('big.bin'))).equals(big), '3 MB round trip in one request each way');
  await assert.rejects(box.readFile(server.remote('nope.txt')), { code: 'NOT_FOUND' });

  if (unix) {
    chmodSync(file, 0o755);
    await box.writeFile(remote, '<h1>Again</h1>');
    assert.equal(statSync(file).mode & 0o777, 0o755, 'an existing file keeps its mode');
  }

  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  const path = `/v1/files/content?path=${encodeURIComponent(remote)}`;
  assert.equal((await raw(server.url, 'GET', path)).status, 401, 'unsigned');
  assert.equal((await raw(server.url, 'GET', path, { secret: deriveFileSecret(master, 'zzzzzzzzzz') })).status, 401, 'wrong secret');
  const body = Buffer.from('replacement');
  const wrongHash = createHash('sha256').update('something else').digest('hex');
  assert.equal((await raw(server.url, 'PUT', path, { body, secret, hash: wrongHash })).body.error.code, 'hash_mismatch');
  const hash = createHash('sha256').update(body).digest('hex');
  assert.equal((await raw(server.url, 'PUT', path, { body, secret, hash, sendBytes: 5 })).status, 'cut');
  await delay(300);
  const before = readFileSync(file, 'utf8');
  assert.notEqual(before, 'replacement', 'a cut upload changes nothing');
  assert.deepEqual(readdirSync(join(server.dir, 'site')), ['index.html'], 'and leaves no temporary file');

  // A secret nobody claimed is refused, also one that doesn't match the claim.
  const takeover = Buffer.from(JSON.stringify({ secret: 'x'.repeat(40) }));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: takeover })).body.error.code, 'kit_unclaimed');
  claim(server, 'y'.repeat(40));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: takeover })).body.error.code, 'kit_unclaimed');
  assert.deepEqual(await box.fileApiStatus(), { state: 'ready', version: '0.1.0' }, 'the secret is unchanged');
  assert.equal(server.errors(), '');
});

test('a server with no secret yet takes none without a claim', async t => {
  const server = await startServer(t);
  const body = Buffer.from(JSON.stringify({ secret: 'x'.repeat(40) }));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body })).body.error.code, 'kit_unclaimed');
  assert.deepEqual(await boxFor(server.url, 'aaaaaaaaaa').fileApiStatus(), { state: 'not_ready', version: '0.1.0' });
});

test('a fork starts with its parent\'s secret and gets its own through a new claim', async t => {
  const server = await startServer(t);
  mock(t, output, output);
  await setUp(server, 'aaaaaaaaaa');
  assert.deepEqual(await boxFor(server.url, 'bbbbbbbbbb').fileApiStatus(), { state: 'not_ready', version: '0.1.0' });
  assert.deepEqual(await setUp(server, 'bbbbbbbbbb'), { state: 'ready', version: '0.1.0' });
  assert.deepEqual(await boxFor(server.url, 'aaaaaaaaaa').fileApiStatus(), { state: 'not_ready', version: '0.1.0' });
});

test('the file API refuses to run as root', async () => {
  const box = new Agent37Instance({ api: new Agent37Api('k'), id: 'aaaaaaaaaa', user: 'root', fileApi: 'baked', fileSecret: () => 'x' });
  await assert.rejects(box.setupFileApi(), { code: 'INVALID_ARGUMENT' });
});

test('the server refuses its own state, relative paths, and folders as files', async t => {
  const server = await startServer(t);
  mock(t, output);
  const box = boxFor(server.url, 'aaaaaaaaaa');
  await setUp(server, 'aaaaaaaaaa');
  await assert.rejects(box.writeFile(server.remote('home', '.agent37-kit', 'x.txt'), 'x'), /forbidden_path/);
  await assert.rejects(box.writeFile(server.remote('home', '.agent37', 'hooks', 'post-restart.sh'), 'x'), /forbidden_path/);
  assert.equal(existsSync(join(server.dir, 'home', '.agent37-kit', 'x.txt')), false);
  await assert.rejects(box.writeFile(server.remote(), 'x'), { code: 'IS_DIRECTORY' });
  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  assert.equal((await raw(server.url, 'GET', '/v1/files/content?path=relative.txt', { secret })).body.error.code, 'relative_path');
  writeFileSync(join(server.dir, 'plain.txt'), 'plain');
  assert.equal((await raw(server.url, 'GET', `/v1/files/content?path=${encodeURIComponent(server.remote('plain.txt'))}`, { secret })).status, 200);
});
