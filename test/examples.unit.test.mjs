// The example tool set (examples/tools/builder-tools.ts), against a mocked API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent37Api, Agent37Instance } from '../dist/index.js';
import { builderTools } from '../examples/tools/builder-tools.ts';
import { control, id, mock, output } from './mock.mjs';

const instance = () => new Agent37Instance({ api: new Agent37Api('unit-test-only'), id, workingDirectory: '/home/node/project' });

/** One line of src/client/jobs.ts's report. */
const jobLine = (job, state, code = '', pid = 77, why = '', outBytes = 0, out = '', ports = '', more = '') => [
  'job', job, state, code, pid, why, ports, outBytes, 0, out, '',
  `/home/node/.cache/agent37-kit/jobs/${job}.out`, `/home/node/.cache/agent37-kit/jobs/${job}.err`, more,
].join('\t') + '\n';

test('queued edits, clipped output, and a preview link the model never sees', async t => {
  const link = `https://${id}-5173-secret123.agent37.app/`;
  const calls = mock(t,
    output, output, // two edits of one file, in order
    // shell: one job line (id, state, exit code, pid, hand-off, ports, sizes, each stream's text as base64, files)
    { ...output, stdout: jobLine('j1', 'finished', 0, '', '', 50, Buffer.from('x'.repeat(10) + '\n…\n' + 'x'.repeat(10)).toString('base64')) },
    { ...output, stdout: '1700000000' }, // ensureProcess
    { url: link, expires_at: Math.floor(Date.now() / 1000) + 28800 }, // signed URL
  );
  const previews = [];
  const tools = builderTools(instance(), { maxOutput: 20, onPreview: p => previews.push(p) });
  assert.deepEqual(Object.keys(tools), ['shell', 'start_server', 'edit_file', 'write_file', 'open_preview']);

  await Promise.all([
    tools.edit_file.execute({ path: 'a.js', old_text: 'one', new_text: 'two' }, {}),
    tools.edit_file.execute({ path: './a.js', old_text: 'two', new_text: 'three' }, {}),
  ]);
  const sent = calls.slice(0, 2).map(c => Buffer.from(c.body.command.match(/^printf %s '([^']+)'/)[1], 'base64').toString());
  assert.deepEqual(sent.map(s => JSON.parse(s)[0].newText), ['two', 'three']);

  const ran = await tools.shell.execute({ command: 'cat big' }, {});
  assert.equal(ran.stdout, `${'x'.repeat(10)}\n…\n${'x'.repeat(10)}`);
  assert.match(ran.note, /All of it is in ~\/\.cache\/agent37-kit\/jobs\/j1\.out \(50 bytes\)/);
  assert.match(calls[2].body.command, /setsid/, 'the command runs as a detached job');
  assert.ok(!calls[2].body.command.includes('cat big'), 'the command travels as base64');

  const opened = await tools.open_preview.execute({ port: 5173, path: '/about' }, {});
  assert.equal(opened.opened, `https://${id}-5173-••••••••.agent37.app/about`);
  assert.ok(!JSON.stringify(opened).includes('secret123'));
  assert.deepEqual(previews, [{ url: `${link}about`, port: 5173, path: '/about' }]);
  assert.match(calls[3].body.command, /server-5173/);
  assert.equal(calls[4].url, `${control}/${id}/signed-url`);
});

test('a command waits for the file changes sent before it, also when one fails, and not for later ones', async () => {
  const box = instance();
  const events = [];
  const finish = {};
  const change = name => new Promise((resolve, reject) => { finish[name] = { resolve, reject }; })
    .finally(() => events.push(`${name} done`));
  box.editFile = path => change(path.split('/').pop());
  box.exec = async () => { events.push('command'); return { ...output, stdout: jobLine('j1', 'finished', 0) }; };
  box.startProcess = async () => { events.push('server'); return ''; };
  const tools = builderTools(box);
  const edit = path => tools.edit_file.execute({ path, old_text: 'a', new_text: 'b' }, {});
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));

  const first = edit('a.js');
  const second = edit('b.js');
  const failed = assert.rejects(second, /no match/);
  const command = tools.shell.execute({ command: 'npx tsc' }, {});
  const server = tools.start_server.execute({ command: 'npm run dev', port: 5173 }, {});
  const later = edit('c.js');
  await settle();
  assert.deepEqual(events, [], 'nothing runs while the edits are being saved');
  finish['a.js'].resolve();
  await settle();
  assert.deepEqual(events, ['a.js done'], 'one of the two is still being saved');
  finish['b.js'].reject(new Error('no match'));
  await Promise.all([first, failed, command, server]);
  assert.deepEqual(events.slice(0, 2), ['a.js done', 'b.js done']);
  assert.deepEqual(events.slice(2).sort(), ['command', 'server'], 'neither waited for c.js');
  finish['c.js'].resolve();
  await later;
});

test('a shell command that could not start is not reported as a success', async t => {
  mock(t, { ...output, exit_code: 143, stdout: '', stderr: 'Terminated' });
  const ran = await builderTools(instance()).shell.execute({ command: 'sleep 999' }, {});
  assert.equal(ran.exitCode, 143);
  assert.match(ran.note, /could not be started/);
});

test('a server started with & keeps the test after it, and one still running after a minute is reported once it ends', async t => {
  const ok = Buffer.from('{"ok":true}\n').toString('base64');
  const calls = mock(t,
    { ...output, stdout: jobLine('j1', 'finished', 0, 4120, '', 12, ok, '5173,', '1') },
    { ...output, stdout: jobLine('j2', 'running', '', 4121, 'waited', 0, '', '5174,') },
    { ...output, stdout: jobLine('j3', 'finished', 0) + jobLine('jX', 'finished', 1) },
  );
  const tools = builderTools(instance());
  const tested = await tools.shell.execute({ command: 'npm run dev & sleep 3; curl -s localhost:5173/api' }, {});
  assert.deepEqual([tested.exitCode, tested.stdout], [0, '{"ok":true}\n'], 'the test output comes back');
  assert.match(tested.note, /^The command ended, but something it started still runs in the background \(it listens on port 5173\)\./);
  assert.match(tested.note, /Stop it with: kill -- -4120/);
  assert.doesNotMatch(calls[0].body.command, /why=port/, 'an open port does not end the wait');
  const dev = await tools.shell.execute({ command: 'npm run dev -- --port 5174' }, {});
  assert.equal(dev.exitCode, null);
  assert.match(dev.note, /^It was still running after a minute \(it listens on port 5174\), so it goes on in the background \(job [0-9a-f-]+\)\./);
  const next = await tools.shell.execute({ command: 'ls' }, {});
  assert.equal(next.exitCode, 0);
  assert.match(next.note, /Background job jX finished with exit code 1\./);
  assert.match(calls[2].body.command, /report '[0-9a-f-]+' ''/, 'the earlier job is asked about in the same exec');
});

test('the example refuses paths outside the project, other sites and reserved ports', async t => {
  mock(t);
  const tools = builderTools(instance());
  await assert.rejects(tools.write_file.execute({ path: '../escape.txt', content: 'x' }, {}), /outside the project/);
  const schema = tools.open_preview.inputSchema;
  assert.equal(schema.safeParse({ port: 7681 }).success, false);
  for (const path of ['//evil.example/x', '/\\evil.example', 'https://evil.example', 'about']) {
    assert.equal(schema.safeParse({ port: 5173, path }).success, false, path);
  }
  assert.equal(schema.safeParse({ port: 5173, path: '/a//b?x=1' }).success, true);
});

test('open_preview refuses a port start_server did not start', async t => {
  mock(t, [200, { ...output, exit_code: 3, stderr: 'Nothing was started under the name server-8080.' }]);
  const tools = builderTools(instance());
  await assert.rejects(tools.open_preview.execute({ port: 8080 }, {}), /Nothing was started on port 8080 with start_server/);
});
