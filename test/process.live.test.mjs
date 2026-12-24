// Live checks of exec with a timeout and of the process scripts, in the
// instance's own sh (the unit tests run them under a local sh).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent37Api, Agent37Instance } from '../dist/index.js';
import { withInstance } from './live-setup.mjs';

// A server that takes 1.5 s to let go of its port after SIGTERM, started through npm
// (so the process the kit starts is a shell, and the server is its grandchild).
const SLOW_SERVER = `const http = require('http');
const server = http.createServer((req, res) => res.end('up ' + process.pid)).listen(8010, '0.0.0.0');
process.on('SIGTERM', () => setTimeout(() => { server.close(); process.exit(0); }, 1500));
`;

test('exec with a timeout, process restarts, error codes and the port deadline', async t => {
  await withInstance('default', async ({ sandbox }) => {
    const box = new Agent37Instance({ api: new Agent37Api(process.env.AGENT37_API_KEY), id: sandbox.instanceId, workingDirectory: '/home/node' });

    await t.test('a command over 128 KB runs with a timeout, and the timeout still kills', async () => {
      const big = `X='${'a'.repeat(200_000)}'; echo "\${#X}"`;
      const out = await box.exec(big, { timeoutSeconds: 60 });
      assert.equal(out.exit_code, 0, out.stderr);
      assert.equal(out.stdout.trim(), '200000');
      const start = Date.now();
      assert.equal((await box.exec('sleep 30', { timeoutSeconds: 2 })).exit_code, 124);
      assert.ok(Date.now() - start < 20_000);
    });

    await t.test('restartProcess restarts "cd app && npm run dev" again and again', async () => {
      await box.writeFiles([
        { path: 'app/server.js', content: SLOW_SERVER },
        { path: 'app/package.json', content: JSON.stringify({ name: 'app', scripts: { dev: 'node server.js' } }) },
      ]);
      await box.startProcess('app', 'cd app && npm run dev', { port: 8010 });
      const pids = new Set();
      for (let i = 0; i < 3; i++) {
        await box.restartProcess('app');
        const answer = (await box.exec('curl -s http://localhost:8010/')).stdout;
        assert.match(answer, /^up \d+$/);
        pids.add(answer);
      }
      assert.equal(pids.size, 3, 'a new server each time');
      const [entry] = (await box.listProcesses()).filter(p => p.name === 'app');
      assert.equal(entry.command, 'cd app && npm run dev', 'the saved command is kept');
    });

    await t.test('an ensure sent with a start waits for it', async () => {
      await box.stopProcess('app');
      const [, started] = await Promise.all([
        box.startProcess('app', 'cd app && npm run dev', { port: 8010 }),
        box.ensureProcess('app'),
      ]);
      assert.match(started, /^\d+$/, 'ensure found the process the start made');
    });

    await t.test('failures carry codes', async () => {
      await assert.rejects(box.ensureProcess('never-started'), { code: 'NOT_FOUND' });
      await assert.rejects(box.restartProcess('never-started'), { code: 'NOT_FOUND' });
      // Port 8010 is held by "app": another process on it is refused before it starts.
      await assert.rejects(box.startProcess('other', 'exec python3 -m http.server 8010', { port: 8010 }), { code: 'PORT_IN_USE' });
      await box.stopProcess('app');
    });

    await t.test('a server that accepts connections and never answers fails after about a minute', async () => {
      const start = Date.now();
      await assert.rejects(
        box.startProcess('hung', `exec node -e "require('net').createServer(() => {}).listen(8012, '0.0.0.0')"`, { port: 8012 }),
        { code: 'PROCESS_FAILED', message: /did not answer within a minute/ },
      );
      const seconds = (Date.now() - start) / 1000;
      assert.ok(seconds < 68, `took ${seconds} s`);
      await box.stopProcess('hung');
    });
  });
});
