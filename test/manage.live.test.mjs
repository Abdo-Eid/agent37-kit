// Managing instances and templates against the real API: settings, network,
// budget, resize, restart, update, snapshot, public URLs, listing.
// Set LIVE_BUILD=1 to also cloud-build a small template (about two minutes).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent37Api, Agent37Instance, packFolder } from '../dist/index.js';

const api = new Agent37Api(process.env.AGENT37_API_KEY);
const tag = { purpose: 'mastra-test', run: Date.now().toString(36) };
const created = [];
const templates = [];

test('managing instances and templates', { timeout: 900_000 }, async t => {
  const box = await Agent37Instance.create({ api, metadata: tag, autoDeleteSeconds: 3600 });
  created.push(await box.id());
  t.after(async () => {
    for (const name of templates) await api.deleteTemplate(name);
    for (const id of created) await api.delete(id);
    for (const id of created) assert.equal((await api.list({ metadata: tag })).some(i => i.id === id), false, `${id} deleted`);
    console.log('deleted instances', created.join(', '), 'templates', templates.join(', ') || 'none');
  });

  await t.test('info and list with a metadata filter', async () => {
    const info = await box.info();
    assert.deepEqual([info.status, info.template, info.auto_sleep, info.idle_timeout_seconds], ['running', 'agent37-base', true, 300]);
    assert.deepEqual((await api.list({ metadata: tag })).map(i => i.id), [info.id]);
  });

  await t.test('configure: name, metadata, auto-sleep and a network allowlist, without a restart', async () => {
    await box.startProcess('web', 'exec python3 -m http.server 8001 --bind 0.0.0.0', { port: 8001, restartOnBoot: true });
    const pid = async () => (await box.exec('cat ~/.agent37-kit/processes/web.pid')).stdout;
    const before = await pid();
    const info = await box.configure({
      name: 'manage-test', metadata: { step: 'configured' }, idleTimeoutSeconds: 600,
      network: { allow: ['registry.npmjs.org'] },
    });
    assert.deepEqual([info.name, info.metadata.step, info.metadata.purpose, info.idle_timeout_seconds],
      ['manage-test', 'configured', 'mastra-test', 600]);
    assert.deepEqual(info.network, { allow: ['registry.npmjs.org'] });
    await new Promise(r => setTimeout(r, 5000)); // the policy applies within seconds
    const reach = 'curl -s -o /dev/null -m 8 -w "%{http_code}" https://registry.npmjs.org/ ; echo; curl -s -o /dev/null -m 8 -w "%{http_code}" https://example.com/ ; echo';
    const [npm, other] = (await box.exec(reach)).stdout.trim().split('\n');
    assert.equal(npm, '200');
    assert.notEqual(other, '200', 'a domain off the list is blocked');
    assert.equal(await pid(), before, 'still the same process');
    await box.configure({ network: 'allow-all' });
  });

  await t.test('budget is $0 by default and can be set', async () => {
    assert.equal((await box.budget()).monthly_cap_micros, 0);
    assert.equal((await box.setMonthlyBudget(1_000_000)).monthly_cap_micros, 1_000_000);
    assert.equal((await box.setMonthlyBudget(0)).monthly_cap_micros, 0);
    assert.ok(typeof (await box.usage()) === 'object');
    assert.ok('balance_usd' in await api.billing());
  });

  await t.test('public URL, then revoke it', async () => {
    const open = await box.publicUrl(8001);
    assert.equal((await fetch(open)).status, 200);
    await box.revokePublicUrl(8001);
    assert.deepEqual(await api.publicPorts(await box.id()), []);
    await box.revokePublicUrl(8001); // again: nothing to do
  });

  await t.test('restart and resize: processes started with restartOnBoot come back', async () => {
    const up = 'for i in $(seq 60); do curl -s -o /dev/null -m 2 "http://$(hostname -i | cut -d" " -f1):8001/" && echo up && exit 0; sleep 1; done; echo down';
    await box.restart();
    assert.equal((await box.exec(up)).stdout.trim(), 'up', 'after restart');
    const { resources } = await box.info();
    const info = await box.resize({ disk: resources.disk + 1 });
    assert.equal(info.resources.disk, resources.disk + 1);
    assert.equal((await box.exec(up)).stdout.trim(), 'up', 'after resize');
  });

  await t.test('update keeps the home folder and brings processes back', async () => {
    await box.writeFile('kept.txt', 'kept\n');
    await box.exec('echo gone > /tmp/outside.txt');
    const info = await box.update();
    assert.equal(info.status, 'running');
    assert.equal((await box.exec('cat kept.txt; test -e /tmp/outside.txt && echo still || echo reset')).stdout, 'kept\nreset\n');
    const up = 'for i in $(seq 60); do curl -s -o /dev/null -m 2 "http://$(hostname -i | cut -d" " -f1):8001/" && echo up && exit 0; sleep 1; done; echo down';
    assert.equal((await box.exec(up)).stdout.trim(), 'up');
  });

  await t.test('snapshot to a template, and a new instance from it has the files', async () => {
    const name = `mastra-test-snap-${tag.run}`;
    const template = await box.snapshot(name, { description: 'agent37-kit test' });
    templates.push(name);
    assert.equal(template.name, name);
    const copy = await Agent37Instance.create({ api, template: name, metadata: tag, autoDeleteSeconds: 3600 });
    created.push(await copy.id());
    assert.equal((await copy.exec('cat kept.txt')).stdout, 'kept\n');
    assert.equal((await api.template(name)).revision, 1);
    assert.ok((await api.templates()).some(t => t.name === name));
  });

  await t.test('a missing template is null, and deleting one twice is fine', async () => {
    assert.equal(await api.template('mastra-test-no-such-template'), null);
    await api.deleteTemplate('mastra-test-no-such-template');
  });

  await t.test('cloud-build a template from a folder', { skip: !process.env.LIVE_BUILD }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tpl-'));
    try {
      writeFileSync(join(dir, 'Dockerfile'), 'FROM ghcr.io/agent37-platform/base:2026.10.24a\nUSER root\nRUN echo built > /opt/marker\nUSER node\n');
      const name = `mastra-test-build-${tag.run}`;
      templates.push(name);
      let logged = '';
      const template = await api.buildTemplate({ name, context: await packFolder(dir), onLog: text => { logged += text; } });
      assert.equal(template.revision, 1);
      assert.ok(logged.length > 0, 'build log streamed');
      const built = await Agent37Instance.create({ api, template: name, metadata: tag, autoDeleteSeconds: 3600 });
      created.push(await built.id());
      assert.equal((await built.exec('cat /opt/marker')).stdout, 'built\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
