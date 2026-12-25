// The file API on a real instance: the kit installs its file server on
// agent37-base (fileServer({ mode: 'install' })) and uses it for reads, writes and folder
// downloads. Needs AGENT37_API_KEY; creates one instance and deletes it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import https from 'node:https';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent37Instance, FILE_SERVER_VERSION as version, deriveFileSecret, fileServer, signRequest } from '../dist/index.js';

const key = process.env.AGENT37_API_KEY;
const master = randomBytes(24).toString('base64url');
const fileSecret = id => deriveFileSecret(master, id);
const sha = data => createHash('sha256').update(data).digest('hex');

// One raw request to the file server, to send what the client never would.
function raw(id, method, path, { secret, body, hash, sendBytes } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Agent37-Key': key };
    if (secret) headers.Authorization = signRequest(secret, method, path, hash);
    if (hash) headers['Kit-Content-SHA256'] = hash;
    if (body) headers['Content-Length'] = String(body.length);
    const req = https.request(`https://${id}-3737.agent37.app${path}`, { method, headers }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => { let parsed = text; try { parsed = JSON.parse(text); } catch {} resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on('error', error => (sendBytes === undefined ? reject(error) : resolve({ status: 'cut' })));
    if (sendBytes !== undefined) {
      req.write(body.subarray(0, sendBytes), () => setTimeout(() => req.destroy(), 1500));
    } else req.end(body);
  });
}

test('the file API, installed on agent37-base', async t => {
  const box = await Agent37Instance.create({
    workingDirectory: '/home/node/site', files: fileServer({ mode: 'install', secret: fileSecret }),
    metadata: { purpose: 'agent37-kit-test' }, autoDeleteSeconds: 3600, network: 'allow-all',
  });
  const id = await box.id();
  console.log('instance', id);
  try {
    await t.test('create installs the server and gives it this instance\'s secret', async () => {
      assert.deepEqual(await box.files.status(), { state: 'ready', version });
      const listed = await box.listProcesses();
      assert.ok(listed.some(p => p.name === 'agent37-files' && p.running && p.port === 3737 && p.restartOnBoot));
      assert.equal((await box.exec('stat -c %a ~/.agent37-kit ~/.agent37-kit/file-secret')).stdout, '700\n600\n');
    });

    await t.test('20 MB goes in one request each way, byte for byte', async () => {
      const data = randomBytes(20 * 1024 * 1024);
      let start = Date.now();
      await box.writeFile('data.bin', data);
      const up = Date.now() - start;
      assert.equal((await box.exec('sha256sum data.bin')).stdout.split(' ')[0], sha(data));
      start = Date.now();
      const back = await box.readFile('data.bin');
      console.log(`20 MB: write ${up} ms, read ${Date.now() - start} ms`);
      assert.ok(back.equals(data));
    });

    await t.test('a write keeps the mode and writes through a symlink', async () => {
      await box.writeFile('run.sh', '#!/bin/sh\necho one\n');
      await box.exec('chmod 755 run.sh && ln -sf run.sh link.sh');
      await box.writeFile('link.sh', '#!/bin/sh\necho two\n');
      assert.equal((await box.exec('test -L link.sh && ./run.sh && stat -c %a run.sh')).stdout, 'two\n755\n');
    });

    await t.test('a cut upload changes nothing and leaves no temporary file', async () => {
      await box.writeFile('keep.txt', 'the old content');
      const body = randomBytes(2 * 1024 * 1024);
      const path = `/v1/files/content?path=${encodeURIComponent('/home/node/site/keep.txt')}`;
      assert.equal((await raw(id, 'PUT', path, { secret: fileSecret(id), body, hash: sha(body), sendBytes: 256 * 1024 })).status, 'cut');
      await delay(3000);
      assert.equal(await box.readFile('keep.txt', 'utf8'), 'the old content');
      assert.equal((await box.exec('ls -A | grep -c "^.agent37-" || true')).stdout.trim(), '0');
    });

    await t.test('unsigned, wrongly signed and protected requests are refused', async () => {
      const path = `/v1/files/content?path=${encodeURIComponent('/home/node/site/keep.txt')}`;
      assert.equal((await raw(id, 'GET', path)).body.error.code, 'kit_unauthorized');
      assert.equal((await raw(id, 'GET', path, { secret: deriveFileSecret(master, 'zzzzzzzzzz') })).body.error.code, 'kit_unauthorized');
      const secretFile = `/v1/files/content?path=${encodeURIComponent('~/.agent37-kit/file-secret')}`;
      assert.equal((await raw(id, 'GET', secretFile, { secret: fileSecret(id) })).body.error.code, 'forbidden_path');
    });

    await t.test('a folder downloads as .tar.gz, without the kit\'s state', async () => {
      await box.exec('mkdir -p node_modules/x && echo x > node_modules/x/i.js && cp -r ~/.agent37-kit ./.agent37-kit');
      const parts = [];
      for await (const part of await box.downloadFolder('.')) parts.push(part);
      const list = spawnSync('tar', ['-tzf', '-'], { input: Buffer.concat(parts), encoding: 'utf8' });
      assert.equal(list.status, 0, list.stderr);
      const names = list.stdout.split('\n').filter(Boolean);
      assert.ok(names.includes('site/keep.txt') && names.includes('site/run.sh'), names.join(' '));
      assert.ok(!names.some(n => n.includes('node_modules') || n.includes('.agent37-kit')), names.join(' '));
    });

    await t.test('a secret nobody claimed is refused', async () => {
      const takeover = Buffer.from(JSON.stringify({ secret: 'x'.repeat(40) }));
      assert.equal((await raw(id, 'PUT', '/v1/files/secret', { body: takeover })).body.error.code, 'kit_unclaimed');
      assert.deepEqual(await box.files.status(), { state: 'ready', version });
    });

    await t.test('without the file server, a folder still downloads over exec', async () => {
      const plain = new Agent37Instance({ id, workingDirectory: '/home/node/site' });
      const parts = [];
      for await (const part of await plain.downloadFolder('.')) parts.push(part);
      const names = spawnSync('tar', ['-tzf', '-'], { input: Buffer.concat(parts), encoding: 'utf8' }).stdout.split('\n');
      assert.ok(names.includes('site/keep.txt') && !names.some(n => n.includes('node_modules')), names.join(' '));
      assert.equal((await plain.exec('ls ~/.cache/agent37-kit | grep -c tar.gz || true')).stdout.trim(), '0', 'the temporary archive is removed');
    });

    await t.test('the example shell tool: short and long output, a 200 KB command, a failing exit', async () => {
      const { builderTools } = await import('../examples/tools/builder-tools.ts');
      const tools = builderTools(box);
      const short = await tools.shell.execute({ command: 'echo hi; echo oops >&2' }, {});
      assert.deepEqual([short.exitCode, short.stdout, short.stderr, short.note], [0, 'hi\n', 'oops\n', undefined]);
      const long = await tools.shell.execute({ command: 'yes x | head -c 60000' }, {});
      assert.ok(long.stdout.length < 25_000 && long.stdout.includes('…'));
      const saved = long.note.match(/~\/\.cache\/agent37-kit\/jobs\/[0-9a-f-]+\.out/)[0];
      assert.equal((await box.exec(`wc -c < ${saved}`)).stdout.trim(), '60000', 'all of it is in the file the note names');
      const big = await tools.shell.execute({ command: `X='${'a'.repeat(200_000)}'; echo "\${#X}"` }, {});
      assert.equal(big.stdout, '200000\n');
      const huge = await tools.shell.execute({ command: `X='${'b'.repeat(700_000)}'; echo "\${#X}"` }, {});
      assert.equal(huge.stdout, '700000\n', 'a command too big for one exec goes up as a file');
      assert.equal((await tools.shell.execute({ command: 'exit 3' }, {})).exitCode, 3);
    });

    await t.test('a fork gets its own secret', async () => {
      const copy = await box.fork({ metadata: { purpose: 'agent37-kit-test' } });
      try {
        assert.deepEqual(await copy.files.status(), { state: 'ready', version });
        assert.equal(await copy.readFile('keep.txt', 'utf8'), 'the old content');
        const copyId = await copy.id();
        const path = `/v1/files/content?path=${encodeURIComponent('/home/node/site/keep.txt')}`;
        assert.equal((await raw(copyId, 'GET', path, { secret: fileSecret(id) })).body.error.code, 'kit_unauthorized', 'the parent\'s secret no longer opens the copy');
      } finally {
        await copy.delete();
      }
    });

    await t.test('a request wakes a sleeping instance', async () => {
      await box.sleep();
      for (let i = 0; i < 30 && (await box.info()).status !== 'sleeping'; i++) await delay(2000);
      assert.equal((await box.info()).status, 'sleeping');
      const start = Date.now();
      assert.equal(await box.readFile('keep.txt', 'utf8'), 'the old content');
      console.log(`read from asleep: ${Date.now() - start} ms`);
    });

    await t.test('after a restart the boot hook starts the server again', async () => {
      await box.restart();
      let state;
      for (let i = 0; i < 30; i++) {
        state = await box.files.status();
        if (state.state === 'ready') break;
        await delay(2000);
      }
      assert.deepEqual(state, { state: 'ready', version });
      assert.equal(await box.readFile('keep.txt', 'utf8'), 'the old content');
    });
  } finally {
    await box.delete();
    console.log('deleted', id);
  }
});
