// Listing processes and files, running several scripts in one exec, and
// reading metrics: what a UI showing an instance needs. Also measures how long
// one view takes to load with each approach.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent37Api, Agent37Instance } from '../dist/index.js';
import { listFilesScript, listProcessesScript, parseFileList, parseProcessList, processLogsScript } from '../dist/scripts.js';

const api = new Agent37Api(process.env.AGENT37_API_KEY);

test('a view of an instance in one round trip', { timeout: 600_000 }, async t => {
  const box = await Agent37Instance.create({
    api, workingDirectory: '/home/node/site', autoDeleteSeconds: 3600, metadata: { purpose: 'mastra-test' },
  });
  t.after(() => box.delete());

  await box.exec('mkdir -p page1 node_modules/x .hidden && for i in $(seq 300); do echo x > page1/f$i.html; done && echo y > node_modules/x/a.js');
  await box.startProcess('web', 'exec python3 -m http.server 5173 --bind 0.0.0.0', { port: 5173, restartOnBoot: true });
  // A server that accepts connections and never answers: it must not slow the listing down.
  await box.writeFile('hang.py', "import socket\ns=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('0.0.0.0',5175));s.listen(9)\nc=[]\nwhile True: c.append(s.accept()[0])\n");
  await box.startProcess('hung', 'cd /home/node/site\nexec python3 hang.py');

  await t.test('listProcesses: every process at once, with its command', async () => {
    const list = await box.listProcesses();
    assert.deepEqual(list.map(p => [p.name, p.running, p.port, p.restartOnBoot]),
      [['hung', true, null, false], ['web', true, 5173, true]]);
    assert.equal(list[0].command, 'cd /home/node/site\nexec python3 hang.py', 'multi-line command kept');
  });

  await t.test('listFiles: one request, skipping node_modules and hidden names, with a cap', async () => {
    const { entries, more } = await box.listFiles('.');
    assert.equal(more, false);
    assert.equal(entries.filter(e => e.path.startsWith('page1/')).length, 300);
    assert.ok(!entries.some(e => e.path.startsWith('node_modules') || e.path.startsWith('.hidden')));
    const capped = await box.listFiles('.', { max: 10 });
    assert.deepEqual([capped.entries.length, capped.more], [10, true]);
    await assert.rejects(box.listFiles('nope'), { code: 'NOT_FOUND' });
  });

  await t.test('runTogether: three views in one exec, each with its own result', async () => {
    const view = await box.runTogether({
      processes: listProcessesScript(),
      files: listFilesScript('/home/node/site', { max: 2000 }),
      log: processLogsScript('web', 50),
      failing: 'echo oops >&2; exit 3',
    });
    assert.equal(parseProcessList(view.processes.stdout).length, 2);
    // 300 pages and hang.py; node_modules and .hidden are skipped.
    assert.equal(parseFileList(view.files.stdout).entries.filter(e => e.type === 'file').length, 301);
    assert.equal(view.log.exit_code, 0);
    assert.deepEqual([view.failing.exit_code, view.failing.stderr], [3, 'oops\n']);
  });

  await t.test('metrics come from Agent37 and include the limits', async () => {
    const metrics = await box.metrics();
    assert.ok(metrics.limits.memory_bytes > 0 && metrics.limits.disk_bytes > 0);
    assert.ok(Array.isArray(metrics.series.memory_bytes));
  });

  await t.test('timing: one view loaded the slow way and the fast way', async () => {
    const id = await box.id();
    const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const portCheck = `IP=$(hostname -i | cut -d' ' -f1); for p in 5173 5175; do ( curl -s -o /dev/null -m 5 "http://$IP:$p/" ) & done; wait`;
    const slow = [], fast = [];
    for (let round = 0; round < 5; round++) {
      let t0 = performance.now();
      // A chain: state, then two execs at once (one asks each port with a 5 s timeout), then state and a log.
      await api.get(id);
      await Promise.all([api.exec(id, portCheck), api.exec(id, listFilesScript('/home/node/site'))]);
      await api.get(id);
      await api.exec(id, processLogsScript('web', 50));
      slow.push(performance.now() - t0);
      t0 = performance.now();
      // State and one exec in parallel, no port probing.
      await Promise.all([box.info(), box.runTogether({
        processes: listProcessesScript(), files: listFilesScript('/home/node/site'), log: processLogsScript('web', 50),
      })]);
      fast.push(performance.now() - t0);
    }
    console.log(`one view, median of 5: chain ${Math.round(median(slow))} ms, one exec ${Math.round(median(fast))} ms`);
    assert.ok(median(fast) < median(slow));
  });
});
