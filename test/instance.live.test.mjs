import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { Agent37Api, Agent37Instance } from '../dist/index.js';
import { builderTools } from '../examples/tools/builder-tools.ts';
import { withInstance } from './live-setup.mjs';

const folder = "/home/node/my 'project'";

test('Agent37Instance, and the example tools on it', async t => {
  await withInstance('default', async ({ sandbox }) => {
    const api = new Agent37Api(process.env.AGENT37_API_KEY);
    const box = new Agent37Instance({ api, id: sandbox.instanceId, workingDirectory: folder });
    const previews = [];
    const tools = builderTools(box, { onPreview: p => previews.push(p) });
    await sandbox.executeCommand(`mkdir -p "${folder}"`);

    await t.test('writes a large file whole and edits it in place', async () => {
      const big = randomBytes(700_000).toString('base64'); // about 930 KB of text: three upload requests
      await box.writeFile('data/big.txt', big);
      const sum = await box.exec('sha256sum data/big.txt');
      assert.equal(sum.stdout.split(' ')[0], createHash('sha256').update(big).digest('hex'));
      await box.writeFiles([{ path: 'index.html', content: '<h1>Hello "$USER" `x`</h1>\n' }, { path: 'a/b.txt', content: 'b' }]);
      await box.editFile('index.html', [{ oldText: 'Hello', newText: 'Hi' }]);
      assert.equal((await box.exec('cat index.html')).stdout, '<h1>Hi "$USER" `x`</h1>\n');
      assert.equal((await box.exec('ls -A')).stdout, 'a\ndata\nindex.html\n', 'no temporary files left');
    });

    await t.test('edits keep a script executable and a symlink a symlink', async () => {
      await box.writeFile('run.sh', '#!/bin/sh\necho one\n');
      await box.exec('chmod 755 run.sh && ln -s run.sh link.sh');
      await box.editFile('link.sh', [{ oldText: 'one', newText: 'two' }]);
      await box.writeFile('run.sh', '#!/bin/sh\necho three\n');
      assert.equal((await box.exec('test -L link.sh && ./run.sh && stat -c %a run.sh')).stdout, 'three\n755\n');
    });

    await t.test('a failed edit changes nothing and says why', async () => {
      await assert.rejects(box.editFile('index.html', [{ oldText: 'Hi', newText: 'Yo' }, { oldText: 'nope', newText: '' }]),
        /Edit 2 of 2: the text to replace was not found.*Nothing was changed/s);
      assert.equal((await box.exec('cat index.html')).stdout, '<h1>Hi "$USER" `x`</h1>\n');
    });

    await t.test('exec returns cut output flagged instead of failing', async () => {
      assert.equal((await box.exec('yes x | head -c 600000')).truncated, true);
    });

    await t.test('processes: start with a port, status, logs, a link, stop', async () => {
      await box.startProcess('web', 'exec python3 -m http.server 8001 --bind 0.0.0.0', { port: 8001 });
      const status = await box.processStatus('web');
      assert.deepEqual([status.known, status.running, status.port], [true, true, 8001]);
      const link = await box.url(8001);
      assert.equal(await (await fetch(new URL('/index.html', link.url))).text(), '<h1>Hi "$USER" `x`</h1>\n');
      assert.match(await box.processLogs('web'), /GET \/index\.html/);
      await box.stopProcess('web');
      assert.deepEqual(await box.processStatus('web'), { known: false });
    });

    await t.test('a process without a port, and one that only listens on localhost', async () => {
      assert.match(await box.startProcess('once', 'echo done > once.txt'), /already exited/);
      assert.equal((await box.exec('cat once.txt')).stdout, 'done\n');
      await assert.rejects(box.startProcess('local', 'exec python3 -m http.server 8002 --bind 127.0.0.1', { port: 8002 }),
        /only listens on localhost/);
      await box.stopProcess('local');
    });

    await t.test('strips platform variables from commands and processes when asked', async () => {
      const strict = new Agent37Instance({ api, id: sandbox.instanceId, workingDirectory: folder, stripPlatformEnv: true });
      await strict.startProcess('env', 'env > env.txt');
      assert.doesNotMatch((await strict.exec('cat env.txt')).stdout, /^(AGENT37|OPENCLAW)_/m);
      assert.doesNotMatch((await strict.exec('env')).stdout, /^(AGENT37|OPENCLAW)_/m);
      assert.match((await box.exec('env')).stdout, /^AGENT37_/m);
    });

    await t.test('example tools: start_server, a masked preview, and no link for other ports', async () => {
      await tools.start_server.execute({ port: 8001, command: 'exec python3 -m http.server 8001 --bind 0.0.0.0' }, {});
      const opened = await tools.open_preview.execute({ port: 8001, path: '/index.html' }, {});
      assert.match(opened.opened, /-8001-••••••••\.agent37\.app\/index\.html$/);
      assert.equal((await fetch(previews[0].url)).status, 200);
      await box.exec('nohup python3 -m http.server 8003 --bind 0.0.0.0 > /dev/null 2>&1 &');
      await delay(1000);
      await assert.rejects(tools.open_preview.execute({ port: 8003 }, {}), /Nothing was started on port 8003/);
      await box.exec('pkill -f "http.server 8003" || true');
      await assert.rejects(tools.write_file.execute({ path: '../escape.txt', content: 'x' }, {}), /outside the project/);
    });

    await t.test("sandbox.instance shares the sandbox's instance with Mastra's tools", async () => {
      const workspace = new Workspace({ sandbox }); // not destroyed here: that deletes the instance
      await workspace.init();
      const mastraTools = await createWorkspaceTools(workspace);
      await sandbox.instance.writeFile(`${folder}/c.txt`, 'from the instance\n');
      const listed = await mastraTools.mastra_workspace_execute_command.execute({ command: `cat "${folder}/c.txt"` }, {});
      assert.match(JSON.stringify(listed), /from the instance/);
    });

    await t.test('after a restart the boot hook starts only processes marked for it', async () => {
      const hook = await box.exec('cat ~/.agent37/hooks/post-restart.sh');
      assert.equal(hook.stdout.match(/agent37-kit: restart processes/g)?.length, 1, 'one hook line');
      await box.startProcess('job', 'echo ran >> job.txt'); // not marked
      await delay(500);
      const pidFile = 'cat ~/.agent37-kit/processes/server-8001.pid';
      const before = (await box.exec(pidFile)).stdout;
      assert.equal(await api.transition(sandbox.instanceId, 'stop'), 'stopped');
      // No start call of ours: the next exec finds the instance stopped and starts it.
      const check = 'for i in $(seq 60); do curl -s -o /dev/null -m 2 "http://$(hostname -i | cut -d" " -f1):8001/" && echo up && exit 0; sleep 1; done; echo down';
      assert.equal((await box.exec(check)).stdout.trim(), 'up');
      assert.notEqual((await box.exec(pidFile)).stdout, before, 'a new process, started by the hook');
      assert.equal((await box.exec('cat job.txt')).stdout, 'ran\n', 'the unmarked job did not run again');
    });

    await t.test('sleep, then a link request wakes the instance with the server still running', async () => {
      const pidFile = 'cat ~/.agent37-kit/processes/server-8001.pid';
      const before = (await box.exec(pidFile)).stdout;
      await box.sleep();
      const link = await box.url(8001);
      assert.equal((await fetch(link.url)).status, 200);
      assert.equal((await box.exec(pidFile)).stdout, before, 'the same process');
    });
  });
});
