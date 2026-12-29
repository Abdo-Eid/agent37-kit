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
import { Agent37Api, Agent37Instance, FILE_SERVER, FILE_SERVER_VERSION, deriveFileSecret, fileServer, signRequest } from '../dist/index.js';
import { mock, output } from './mock.mjs';

const master = 'unit-test-master-secret';
const unix = process.platform !== 'win32';
const version = FILE_SERVER_VERSION;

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
  assert.throws(() => fileServer({ mode: 'baked' }), { code: 'INVALID_ARGUMENT' }, 'no secret and no master');
  assert.throws(() => fileServer({ mode: 'on', secret: () => 'x' }), { code: 'INVALID_ARGUMENT' });
});

// The server takes Linux paths. On Windows the folder goes on the current drive's root, so a
// "/kit-files-…" path means the same folder to the server and to these asserts.
function scratch() {
  const dir = unix ? mkdtempSync(join(tmpdir(), 'kit-files-')) : mkdtempSync(join(parse(process.cwd()).root, 'kit-files-'));
  const remote = unix ? dir : '/' + dir.slice(parse(dir).root.length).replaceAll('\\', '/');
  return { dir, remote: (...parts) => [remote, ...parts].join('/') };
}

async function startServer(t, env = {}) {
  const { dir, remote } = scratch();
  const port = 20000 + Math.floor(Math.random() * 20000);
  writeFileSync(join(dir, 'file-server.cjs'), FILE_SERVER);
  const home = join(dir, 'home');
  const child = spawn(process.execPath, [join(dir, 'file-server.cjs')], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      KIT_FILES_PORT: String(port), KIT_FILES_HOST: '127.0.0.1', KIT_FILES_SECRET_FILE: join(dir, 'state', 'file-secret'),
      ...env,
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
  api: new Agent37Api('unit-test-only'), id,
  files: fileServer({ mode: 'baked', url, secret: instanceId => deriveFileSecret(master, instanceId) }),
});

// What the claim exec does on an instance, done here (the exec itself is mocked).
function claim(server, secret) {
  mkdirSync(join(server.dir, 'state'), { recursive: true });
  writeFileSync(join(server.dir, 'state', 'file-claim'), createHash('sha256').update(secret).digest('hex'), { mode: 0o600 });
}

async function setUp(server, id) {
  claim(server, deriveFileSecret(master, id));
  return boxFor(server.url, id).files.setup();
}

// A raw signed request, to test what the client never sends.
function raw(url, method, path, { body, secret, hash, sendBytes, at } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (secret) headers.Authorization = signRequest(secret, method, path, hash, at);
    if (hash) headers['Kit-Content-SHA256'] = hash;
    if (body) headers['Content-Length'] = String(body.length);
    const req = http.request(`${url}${path}`, { method, headers }, res => {
      let text = '';
      // An answer broken off after its headers (a cut archive) is an error, not a hang.
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error('answer cut off')); });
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
  assert.deepEqual(await box.files.status(), { state: 'not_ready', version });
  claim(server, deriveFileSecret(master, 'aaaaaaaaaa'));
  assert.deepEqual(await box.files.setup(), { state: 'ready', version });
  assert.match(calls[0].body.command, /file-claim/, 'one exec writes the claim');
  assert.ok(!calls[0].body.command.includes(deriveFileSecret(master, 'aaaaaaaaaa')), 'the secret itself is never in an exec');
  assert.equal(existsSync(join(server.dir, 'state', 'file-claim')), false, 'a claim is used up');
  if (unix) assert.equal(statSync(join(server.dir, 'state', 'file-secret')).mode & 0o777, 0o600);

  await box.writeFile(remote, '<h1>Hello</h1>');
  assert.equal(readFileSync(file, 'utf8'), '<h1>Hello</h1>');
  assert.equal(await box.readFile(remote, 'utf8'), '<h1>Hello</h1>');
  assert.equal(await box.writeFile(remote, '<h1>Hello</h1>'), 'replaced', 'the server answered 200');
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  assert.equal(await box.writeFile(server.remote('big.bin'), big), 'created', 'the server answered 201');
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
  assert.deepEqual(await box.files.status(), { state: 'ready', version }, 'the secret is unchanged');
  assert.equal(server.errors(), '');
});

test('a server with no secret yet takes none without a claim', async t => {
  const server = await startServer(t);
  const body = Buffer.from(JSON.stringify({ secret: 'x'.repeat(40) }));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body })).body.error.code, 'kit_unclaimed');
  assert.deepEqual(await boxFor(server.url, 'aaaaaaaaaa').files.status(), { state: 'not_ready', version });
});

test('a wrong secret leaves the claim, and sending the stored secret again succeeds', async t => {
  const server = await startServer(t);
  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  const claimFile = join(server.dir, 'state', 'file-claim');
  claim(server, secret);
  const wrong = Buffer.from(JSON.stringify({ secret: 'x'.repeat(40) }));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: wrong })).body.error.code, 'kit_unclaimed');
  assert.ok(existsSync(claimFile), 'another user guessing can\'t use the claim up');
  const right = Buffer.from(JSON.stringify({ secret }));
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: right })).status, 200);
  assert.equal(existsSync(claimFile), false, 'a matching secret uses it');
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: right })).status, 200, 'a resend after a lost answer');
  assert.equal((await raw(server.url, 'PUT', '/v1/files/secret', { body: wrong })).body.error.code, 'kit_unclaimed');
  assert.deepEqual(await boxFor(server.url, 'aaaaaaaaaa').files.status(), { state: 'ready', version });
});

test('an upload\'s signature lasts longer by its size, a read\'s does not', async t => {
  const server = await startServer(t);
  mock(t, output);
  await setUp(server, 'aaaaaaaaaa');
  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  const path = `/v1/files/content?path=${encodeURIComponent(server.remote('late.bin'))}`;
  const at = Date.now() - 400_000; // signed 400 s ago: past 5 minutes
  const small = Buffer.from('small');
  const smallHash = createHash('sha256').update(small).digest('hex');
  assert.equal((await raw(server.url, 'PUT', path, { body: small, secret, hash: smallHash, at })).body.error.code, 'kit_unauthorized');
  const big = Buffer.alloc(8 * 1024 * 1024, 1); // 128 more seconds
  const bigHash = createHash('sha256').update(big).digest('hex');
  assert.equal((await raw(server.url, 'PUT', path, { body: big, secret, hash: bigHash, at })).status, 201);
  assert.equal((await raw(server.url, 'GET', path, { secret, at })).status, 401, 'a read gets no extra time');
});

test('reads send only what content-length promised, and modes are permission bits only', async t => {
  const server = await startServer(t);
  mock(t, output);
  const box = boxFor(server.url, 'aaaaaaaaaa');
  await setUp(server, 'aaaaaaaaaa');
  await box.writeFile(server.remote('empty.txt'), '');
  assert.equal(await box.readFile(server.remote('empty.txt'), 'utf8'), '');
  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  const body = Buffer.from('#!/bin/sh\n');
  const hash = createHash('sha256').update(body).digest('hex');
  const at = (mode) => `/v1/files/content?path=${encodeURIComponent(server.remote('run.sh'))}&mode=${mode}`;
  assert.equal((await raw(server.url, 'PUT', at('4755'), { body, secret, hash })).body.error.code, 'validation_error');
  assert.equal((await raw(server.url, 'PUT', at('755'), { body, secret, hash })).status, 201);
  if (unix) assert.equal(statSync(join(server.dir, 'run.sh')).mode & 0o7777, 0o755);
});

test('an archive that tar can\'t make breaks that answer, not the server', async t => {
  const empty = mkdtempSync(join(tmpdir(), 'kit-no-tar-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const server = await startServer(t, { PATH: empty, Path: empty });
  mock(t, output);
  await setUp(server, 'aaaaaaaaaa');
  mkdirSync(join(server.dir, 'site'), { recursive: true });
  const secret = deriveFileSecret(master, 'aaaaaaaaaa');
  await assert.rejects(raw(server.url, 'GET', `/v1/files/archive?path=${encodeURIComponent(server.remote('site'))}`, { secret }));
  assert.equal((await fetch(`${server.url}/v1/files/kit`)).status, 200, 'the server still answers');
});

test('a fork starts with its parent\'s secret and gets its own through a new claim', async t => {
  const server = await startServer(t);
  mock(t, output, output);
  await setUp(server, 'aaaaaaaaaa');
  assert.deepEqual(await boxFor(server.url, 'bbbbbbbbbb').files.status(), { state: 'not_ready', version });
  assert.deepEqual(await setUp(server, 'bbbbbbbbbb'), { state: 'ready', version });
  assert.deepEqual(await boxFor(server.url, 'aaaaaaaaaa').files.status(), { state: 'not_ready', version });
});

test('the file API refuses to run as root', async () => {
  const box = new Agent37Instance({ api: new Agent37Api('k'), id: 'aaaaaaaaaa', user: 'root', files: fileServer({ mode: 'baked', secret: () => 'x' }) });
  await assert.rejects(box.files.setup(), { code: 'INVALID_ARGUMENT' });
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
