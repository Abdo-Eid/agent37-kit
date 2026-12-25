// Cloud-builds templates/builder (the kit's file server baked in, a `runner`
// user, no web terminal) and checks it on a real instance with
// fileServer({ mode: 'baked' }). Set LIVE_BUILD=1 to run it (a build takes a few minutes). Creates
// one template and one instance and deletes both.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent37Api, Agent37Instance, FILE_SERVER_VERSION, deriveFileSecret, fileServer, packFolder } from '../dist/index.js';
import { quote } from '../dist/scripts.js';

const master = randomBytes(24).toString('base64url');

test('the builder template runs the file server, and runner can\'t use it', { skip: !process.env.LIVE_BUILD }, async t => {
  const api = new Agent37Api(process.env.AGENT37_API_KEY);
  const name = `a37kit-test-builder-${randomBytes(3).toString('hex')}`;
  let box;
  try {
    const template = await api.buildTemplate({ name, context: await packFolder(fileURLToPath(new URL('../templates/builder', import.meta.url))) });
    console.log('built', template.name, 'revision', template.revision);
    // Created with the file API off, as an app that doesn't use it would: the server still runs.
    const plain = await Agent37Instance.create({
      template: name, workingDirectory: '/home/node/site', metadata: { purpose: 'agent37-kit-test' }, autoDeleteSeconds: 3600,
    });
    const id = await plain.id();
    box = plain; // so the instance is deleted whatever fails below
    console.log('instance', id);
    const asRunner = command => api.exec(id, `runuser -u runner -- env -i PATH=/usr/local/bin:/usr/bin:/bin sh -c ${quote(command)}`, { user: 'root' });

    await t.test('with no secret set yet, runner can\'t claim the server', async () => {
      const takeover = await asRunner(`curl -s -X PUT --data '{"secret":"${'x'.repeat(40)}"}' http://127.0.0.1:3737/v1/files/secret`);
      assert.match(takeover.stdout, /kit_unclaimed/);
      const claim = await asRunner('echo 0000 > /home/node/.agent37-kit/file-claim');
      assert.notEqual(claim.exit_code, 0, 'runner can\'t write a claim either');
    });

    box = new Agent37Instance({
      id, api, workingDirectory: '/home/node/site',
      files: fileServer({ mode: 'baked', secret: instanceId => deriveFileSecret(master, instanceId) }),
    });
    await t.test('the server is up from boot and takes the secret over HTTPS', async () => {
      assert.deepEqual(await box.files.setup(), { state: 'ready', version: FILE_SERVER_VERSION });
      await box.writeFile('index.html', '<h1>baked</h1>');
      assert.equal(await box.readFile('index.html', 'utf8'), '<h1>baked</h1>');
      assert.equal((await box.listProcesses()).length, 0, 'started by the image, not as a kit process');
    });

    await t.test('runner can neither read the secret nor call the server unsigned', async () => {
      assert.notEqual((await asRunner('cat /home/node/.agent37-kit/file-secret')).exit_code, 0);
      const unsigned = await asRunner('curl -s "http://127.0.0.1:3737/v1/files/content?path=/home/node/site/index.html"');
      assert.match(unsigned.stdout, /kit_unauthorized/);
      const takeover = await asRunner(`curl -s -X PUT --data '{"secret":"${'x'.repeat(40)}"}' http://127.0.0.1:3737/v1/files/secret`);
      assert.match(takeover.stdout, /kit_unclaimed/);
      assert.deepEqual(await box.files.status(), { state: 'ready', version: FILE_SERVER_VERSION }, 'the secret is unchanged');
    });

    await t.test('nothing listens on the web terminal port', async () => {
      assert.notEqual((await box.exec('curl -s -m 3 -o /dev/null http://127.0.0.1:7681/')).exit_code, 0);
    });
  } finally {
    if (box) await box.delete();
    await api.deleteTemplate(name);
  }
});
