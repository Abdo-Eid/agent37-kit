import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import https from 'node:https';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent37Api, Agent37Instance, BLOCKED_PORTS, fileServer, maskSecret } from '../dist/index.js';
import { RETRY_WAITS_MS } from '../dist/client/api.js';
import {
  ensureProcessScript as ensureProcess, installBootHookScript as installBootHook, listFilesScript, listProcessesScript,
  parseFileList, parseProcessList, processLogsScript as processLogs, processStatusScript as processStatus,
  restartProcessScript as restartProcess, startProcessScript as startProcess, stopProcessScript as stopProcess,
  PROCESS_EXIT, START_SERVER_EXIT, jobStatusScript, listServersScript, parseJobReports, parseServerList, runJobScript, startServerScript,
  stopServerScript,
} from '../dist/scripts.js';
import { gzipSync } from 'node:zlib';
import { EDIT_SCRIPT } from '../dist/client/edit-script.js';
import { writeFile } from '../dist/client/files.js';
import { control, exec, id, mock, output } from './mock.mjs';

const apiKey = 'unit-test-only';
const instance = options => new Agent37Instance({ api: new Agent37Api(apiKey), id, ...options });

test('retries try_again for about a minute in all', () => {
  const total = RETRY_WAITS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 55_000 && total <= 65_000, `retry window ${total} ms`);
});

test('never makes a URL for the browser terminal or the platform ports, before any request', async t => {
  const calls = mock(t);
  const api = new Agent37Api(apiKey);
  assert.deepEqual([...BLOCKED_PORTS].sort((a, b) => a - b), [3737, 7681, 22022, 22023]);
  for (const port of [3737, 7681, 22022, 22023, 0, 70000]) {
    await assert.rejects(api.signedUrl(id, port, 3600, true), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(api.publicPort(id, port), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(instance().url(port), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(calls.length, 0);
});

test('exec throws on truncated output unless the caller allows it', async t => {
  mock(t, { ...output, stdout: 'x', truncated: true }, { ...output, stdout: 'x', truncated: true });
  const api = new Agent37Api(apiKey);
  await assert.rejects(api.exec(id, 'yes'), { code: 'OUTPUT_TRUNCATED' });
  assert.equal((await api.exec(id, 'yes', { allowTruncated: true })).truncated, true);
});

// The edit script runs on the instance with plain Node; here it runs locally.
function edit(path, edits) {
  return spawnSync(process.execPath, ['-e', EDIT_SCRIPT, path], { input: JSON.stringify(edits), encoding: 'utf8' });
}

test('edit script applies all edits against the original text, or none', t => {
  const dir = mkdtempSync(join(tmpdir(), 'edit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.js');
  writeFileSync(file, 'const a = 1;\nconst b = 2;\n// $& stays literal\n');

  let run = edit(file, [{ oldText: 'a = 1', newText: 'a = "$&"' }, { oldText: 'b = 2', newText: 'b = 3' }]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(file, 'utf8'), 'const a = "$&";\nconst b = 3;\n// $& stays literal\n');

  const before = readFileSync(file, 'utf8');
  for (const [edits, reason] of [
    [[{ oldText: 'missing', newText: '' }], /not found/],
    [[{ oldText: 'const', newText: 'let' }], /more than once/],
    [[{ oldText: '', newText: 'x' }], /empty/],
    [[{ oldText: 'const a', newText: 'x' }, { oldText: 'a = "', newText: 'y' }], /overlaps/],
    [[{ oldText: 'b = 3', newText: 'b = 4' }, { oldText: 'missing', newText: '' }], /Edit 2 of 2/],
  ]) {
    run = edit(file, edits);
    assert.equal(run.status, 1);
    assert.match(run.stderr, reason);
    assert.match(run.stderr, /Nothing was changed\.$/);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  assert.match(edit(join(dir, 'nope.js'), [{ oldText: 'a', newText: 'b' }]).stderr, /does not exist/);
  assert.match(edit(dir, [{ oldText: 'a', newText: 'b' }]).stderr, /folder/);
  writeFileSync(join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0xff, 0xfe]));
  assert.match(edit(join(dir, 'image.png'), [{ oldText: 'P', newText: 'Q' }]).stderr, /not a text file/);
  assert.deepEqual(readdirSync(dir).sort(), ['a.js', 'image.png'], 'no temporary files left behind');
});

test('edit script keeps the mode and edits through a symlink', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'edit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'run.sh');
  writeFileSync(file, '#!/bin/sh\necho one\n', { mode: 0o755 });
  execFileSync('ln', ['-s', 'run.sh', join(dir, 'link.sh')]);
  assert.equal(edit(join(dir, 'link.sh'), [{ oldText: 'one', newText: 'two' }]).status, 0);
  assert.equal(execFileSync(file, { encoding: 'utf8' }), 'two\n');
  assert.equal(execFileSync('readlink', [join(dir, 'link.sh')], { encoding: 'utf8' }).trim(), 'run.sh');
});

test('every process script is valid shell, and the boot hook restarts only processes marked for it', () => {
  const scripts = [
    startProcess('web', 'npm run dev -- --host 0.0.0.0', { cwd: "/home/node/my 'app'", port: 5173, restartOnBoot: true, stripPlatformEnv: true }),
    startProcess('build', 'npm run build', { cwd: '/home/node/project' }, '/var/state'),
    stopProcess('web'), processStatus('web'), processLogs('web', 20), ensureProcess('web'), restartProcess('web'),
    installBootHook(),
  ];
  for (const script of scripts) {
    const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
  const restart = Buffer.from(installBootHook().match(/printf %s '([A-Za-z0-9+/=]+)'/)[1], 'base64').toString();
  assert.match(restart, /"\$D"\/\*\.boot/);
  assert.equal(spawnSync('sh', ['-n'], { input: restart }).status, 0);
  assert.match(scripts[0], /^: > "\$D\/\$N\.boot"$/m, 'boot mark when asked');
  assert.doesNotMatch(scripts[1], /^: > "\$D\/\$N\.boot"$/m, 'no boot mark unless asked');
  for (const bad of ['../x', 'Web', '', 'a b']) assert.throws(() => startProcess(bad, 'true', { cwd: '/' }), bad);
  assert.throws(() => installBootHook('../etc'));
});

test('masks a link secret in the hostname or the token, or hides a link of an unknown shape', () => {
  assert.equal(maskSecret(`https://${id}-5173-abcdef123.agent37.app/`), `https://${id}-5173-••••••••.agent37.app/`);
  assert.equal(maskSecret(`https://${id}-5173.agent37.app/?a37_token=abc&x=1`), `https://${id}-5173.agent37.app/?a37_token=••••••••&x=1`);
  assert.equal(maskSecret('https://example.com'), '(hidden)');
});

test('an instance resolves paths against its working directory and runs commands there', async t => {
  const calls = mock(t, { ...output, stdout: 'hi' }, output);
  const box = instance({ workingDirectory: '/home/node/site' });
  assert.equal(box.resolve('css/a.css'), '/home/node/site/css/a.css');
  assert.equal(box.resolve('/etc/hosts'), '/etc/hosts', 'the base library does not confine paths');
  assert.equal((await box.exec('echo hi')).stdout, 'hi');
  assert.equal(calls[0].url, exec);
  // `cd` on its own line, so every part of `a & b` runs in the folder.
  assert.equal(calls[0].body.command, "cd '/home/node/site' || exit 1\necho hi");
  await box.exec('ls', { cwd: 'sub', timeoutSeconds: 30 });
  // With a timeout the command goes through a file, never as one argument.
  assert.match(calls[1].body.command, /^cd '\/home\/node\/site\/sub' \|\| exit 1\nF=\$\(mktemp\)/);
  assert.match(calls[1].body.command, /timeout -k 5 30 sh "\$F"/);
  assert.doesNotMatch(calls[1].body.command, /sh -c/);
  assert.throws(() => box.exec('true', { timeoutSeconds: 0 }), { code: 'INVALID_ARGUMENT' });
});

test('a command over 128 KB runs with a timeout, and the timeout still applies', { skip: spawnSync('timeout', ['--version']).status !== 0 }, async t => {
  const calls = mock(t, output, output);
  const box = instance({ workingDirectory: '/' });
  const big = `X='${'a'.repeat(200_000)}'; echo "\${#X} $1"`;
  await box.exec(big, { timeoutSeconds: 30 });
  await box.exec('sleep 5', { timeoutSeconds: 1 });
  // Run what would be sent with a local sh (fed on stdin: Windows can't pass 200 KB as one argument;
  // Agent37 itself splits the command across several arguments). The cd to / is harmless.
  const run = spawnSync('sh', [], { input: calls[0].body.command, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '200000');
  assert.equal(spawnSync('sh', [], { input: calls[1].body.command }).status, 124);
});

test('process failures carry codes, and one name runs its jobs in order', async t => {
  mock(t,
    { ...output, exit_code: PROCESS_EXIT.unknown, stderr: 'Nothing was started under the name web.' },
    { ...output, exit_code: PROCESS_EXIT.portTaken, stderr: 'Port 5173 is answered by another program, not by web.' },
    { ...output, exit_code: 1, stderr: 'The command stopped before port 5173 answered:' },
    { ...output, stdout: 'started' }, { ...output, stdout: '1700000000' });
  const box = instance();
  await assert.rejects(box.ensureProcess('web'), { code: 'NOT_FOUND', details: { process: 'web' } });
  await assert.rejects(box.restartProcess('web'), { code: 'PORT_IN_USE' });
  await assert.rejects(box.startProcess('web', 'npm run dev', { port: 5173 }), { code: 'PROCESS_FAILED', message: /stopped before/ });

  // A start and two ensures sent at once: the ensures wait for the start, and share one exec.
  let active = 0, peak = 0;
  const request = https.request;
  t.mock.method(https, 'request', (...args) => {
    active++; peak = Math.max(peak, active);
    const req = request(...args);
    const end = req.end;
    req.end = data => setTimeout(() => { active--; end(data); }, 10);
    return req;
  });
  const [started, a, b] = await Promise.all([box.startProcess('web', 'npm run dev'), box.ensureProcess('web'), box.ensureProcess('web')]);
  assert.equal(started, 'started');
  assert.equal(a, '1700000000');
  assert.equal(b, a);
  assert.equal(peak, 1, 'never two process jobs for one name at once');
});

test('an empty listing parses as no files', () => {
  assert.deepEqual(parseFileList(''), { entries: [], more: false });
});

test('allowPorts limits links to a list or a check, before any request', async t => {
  const calls = mock(t);
  await assert.rejects(instance({ allowPorts: [5173] }).url(8080), /not allowed/);
  await assert.rejects(instance({ allowPorts: async port => port === 5173 }).url(9119), /not allowed/);
  await assert.rejects(instance({ allowPorts: [5173] }).publicUrl(3737), /not allowed/);
  assert.equal(calls.length, 0);
});

test('an instance starts itself when stopped, then runs the command once', async t => {
  const calls = mock(t,
    [400, { error: { code: 'invalid_request' } }], { id, status: 'stopped' }, { id, status: 'starting' },
    { id, status: 'running' }, { ...output, stdout: 'ok' });
  assert.equal((await instance().exec('echo ok')).stdout, 'ok');
  assert.deepEqual(calls.map(c => `${c.method} ${c.url.replace(/^https:\/\/[^/]+\/v1\/instances/, '')}`),
    [`POST /${id}/exec`, `GET /${id}`, `POST /${id}/start`, `GET /${id}`, `POST /${id}/exec`]);
});

test('links are shared through a store, so a new process reuses them', async t => {
  const link = `https://${id}-5173-secret123.agent37.app/`;
  const calls = mock(t, { url: link, expires_at: Math.floor(Date.now() / 1000) + 3600 });
  const store = new Map();
  assert.equal((await instance({ urlStore: store }).url(5173)).url, link);
  assert.equal((await instance({ urlStore: store }).url(5173)).url, link, 'no second request');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { port: 5173, ttl_seconds: 3600, embed: true });
  assert.deepEqual([...store.keys()], [`${id}:5173:embed`]);
});

test('process status is parsed from the instance', async t => {
  mock(t, { ...output, stdout: '{"known":true,"running":true,"port":5173,"startedAt":1700000000}\n' },
    { ...output, stdout: '{"known":false}\n' });
  assert.deepEqual(await instance().processStatus('web'), { known: true, running: true, port: 5173, startedAt: 1700000000 });
  assert.deepEqual(await instance().processStatus('nope'), { known: false });
});

test('writeFiles writes a few files at a time', async t => {
  mock(t, ...Array.from({ length: 10 }, () => output));
  let active = 0, peak = 0;
  const request = https.request;
  t.mock.method(https, 'request', (...args) => {
    active++; peak = Math.max(peak, active);
    const req = request(...args);
    const end = req.end;
    req.end = data => setTimeout(() => { active--; end(data); }, 5);
    return req;
  });
  await instance().writeFiles(Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })));
  assert.ok(peak > 1 && peak <= 6, `peak ${peak}`);
});

test('listing scripts are valid shell, and their output parses', () => {
  for (const script of [listFilesScript('/home/node/app', { skip: ['dist'], max: 10, maxDepth: 3 }), listProcessesScript()]) {
    assert.equal(spawnSync('sh', ['-n'], { input: script }).status, 0);
  }
  const command = Buffer.from('cd app\nexec npm run dev').toString('base64');
  assert.deepEqual(parseProcessList(`web\t1\t5173\t1700000000\t1\t${command}\njob\t0\t\t0\t0\t\n`), [
    { name: 'job', running: false, port: null, startedAt: 0, restartOnBoot: false, command: '' },
    { name: 'web', running: true, port: 5173, startedAt: 1700000000, restartOnBoot: true, command: 'cd app\nexec npm run dev' },
  ]);
  const listing = gzipSync('f\t12\t1700000000.5\tsrc/a.ts\0d\t4096\t1700000000\tsrc\0f\t1\t1\textra\0');
  assert.deepEqual(parseFileList(listing.toString('base64'), 2), {
    entries: [
      { path: 'src/a.ts', type: 'file', size: 12, modifiedAt: 1700000000.5 },
      { path: 'src', type: 'directory', size: 0, modifiedAt: 1700000000 },
    ],
    more: true,
  });
});

test('runTogether sends one exec and gives each part its own result', async t => {
  const b64 = s => Buffer.from(s).toString('base64');
  const calls = mock(t, { ...output, stdout: `0\t${b64('one\n')}\t\n3\t\t${b64('oops\n')}\n` });
  const result = await instance().runTogether({ a: 'echo one', b: 'echo oops >&2; exit 3' });
  assert.equal(calls.length, 1);
  assert.deepEqual([result.a.exit_code, result.a.stdout, result.b.exit_code, result.b.stderr], [0, 'one\n', 3, 'oops\n']);
  assert.equal(spawnSync('sh', ['-n'], { input: calls[0].body.command }).status, 0);
});

test('fork copies the instance and returns a handle on the copy', async t => {
  const copy = 'zz98yx76wv';
  const calls = mock(t, [201, { id: copy, status: 'running' }]);
  const forked = await instance({ workingDirectory: '/home/node/app' }).fork({ name: 'copy' });
  assert.equal(await forked.id(), copy);
  assert.equal(forked.workingDirectory, '/home/node/app');
  assert.equal(calls[0].url, `${control}/${id}/fork`);
  assert.deepEqual(calls[0].body, { name: 'copy' });
});

test('the file server add-on checks its secret before any billed instance is made', async t => {
  const master = process.env.AGENT37_KIT_FILE_MASTER;
  delete process.env.AGENT37_KIT_FILE_MASTER;
  t.after(() => { if (master !== undefined) process.env.AGENT37_KIT_FILE_MASTER = master; });
  const calls = mock(t);
  // Thrown while the options are written, before create() can run.
  assert.throws(() => Agent37Instance.create({ apiKey: 'k', files: fileServer({ mode: 'install' }) }), { code: 'INVALID_ARGUMENT' });
  assert.equal(calls.length, 0, 'no instance was created');
});

test('listening servers: parsed from ss and /proc, IPv4 and IPv6 merged, the command kept argument by argument', () => {
  const b = text => Buffer.from(text).toString('base64');
  const stdout = [
    'boot\t6d5f55b8-515d-44c0-a46e-42d9c6aa0300\t1766660000\t100',
    'port\t22022\t0.0.0.0',
    'port\t22022\t*',
    // npm rewrites its title as one string padded with spaces (measured).
    `port\t5101\t0.0.0.0\t67\t39\t2500\t${b('/home/node/site/a')}\t${b('/home/node/.cache/x.out (deleted)')}\t${b('npm run dev          ')}`,
    `port\t5101\t[::]\t67\t39\t2500\t${b('/home/node/site/a')}\t${b('/home/node/.cache/x.out (deleted)')}\t${b('npm run dev          ')}`,
    `port\t5173\t127.0.0.1\t90\t88\t3000\t${b('/home/node/site/my app')}\t${b('/home/node/site/my app/dev.log')}\t${b("node\0vite\0--port\0it's 5173\0")}\t0`,
    // npm dropped the `--` of `npm run dev -- --port 5203` (measured); started by an exec that still runs.
    `port\t5203\t0.0.0.0\t53\t39\t3100\t${b('/home/node/site/app')}\t${b('/home/node/site/app/dev.log')}\t${b('npm run dev --port 5203      ')}\t0`,
    `port\t5204\t0.0.0.0\t60\t27\t3200\t${b('/home/node/site')}\t${b('/x.log')}\t${b('timeout\0-k\0')}\t1`,
  ].join('\n');
  const { bootId, servers } = parseServerList(stdout);
  assert.equal(bootId, '6d5f55b8-515d-44c0-a46e-42d9c6aa0300');
  assert.deepEqual(servers.map(s => [s.port, s.reachable, s.pid]),
    [[5101, true, 67], [5173, false, 90], [5203, true, 53], [5204, true, 60], [22022, true, undefined]]);
  assert.deepEqual(servers[2].command, ['npm run dev -- --port 5203'], 'the -- npm dropped is put back');
  const titled = title => parseServerList(`boot\tx\t1\t100\nport\t5400\t0.0.0.0\t9\t8\t1\t\t\t${b(title)}\t0`).servers[0].command;
  assert.deepEqual(titled('npm start --port 5403   '), ['npm start -- --port 5403']);
  assert.deepEqual(titled('npm exec srv --port 5405'), ['npm exec -- srv --port 5405']);
  assert.deepEqual(titled('npm run dev -- --port 5401'), ['npm run dev -- --port 5401'], 'a kept -- is left alone');
  assert.deepEqual(titled('npm run dev'), ['npm run dev']);
  assert.deepEqual([servers[3].inRunningCommand, servers[3].topPid, servers[3].command], [true, undefined, undefined]);
  assert.deepEqual(servers[0].command, ['npm run dev']);
  assert.match(startServerScript({ command: servers[0].command, cwd: '/a', log: '/a/dev.log' }), /nohup 'sh' '-c' 'npm run dev' >/);
  assert.equal(servers[0].cwd, '/home/node/site/a');
  assert.equal(servers[0].startedAt, 1766660025);
  assert.deepEqual(servers[1].command, ['node', 'vite', '--port', "it's 5173"]);
  const start = startServerScript({ command: servers[1].command, cwd: servers[1].cwd, log: '/home/node/site/my app/dev.log' });
  assert.match(start, /nohup 'node' 'vite' '--port' 'it'\\''s 5173' > '\/home\/node\/site\/my app\/dev\.log' 2>&1 < \/dev\/null &/);
  assert.match(start, /^cd '\/home\/node\/site\/my app' \|\| exit 1/);
  assert.match(stopServerScript(39), /^T=39;/);
  assert.throws(() => stopServerScript(1), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => startServerScript({ command: [], cwd: '/', log: '/tmp/x' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => startServerScript({ command: ['x'], cwd: '/', log: '/tmp/x', port: 0 }), { code: 'INVALID_ARGUMENT' });
  assert.doesNotMatch(start, /sport/, 'no port, no wait');
  const waits = startServerScript({ command: ['npm run dev'], cwd: '/a', log: '/a/dev.log', port: 5173, waitSeconds: 30 });
  assert.equal(spawnSync('sh', ['-n'], { input: waits }).status, 0, waits);
  assert.match(waits, /sport = :5173/);
  assert.match(listServersScript(), /ss -ltnpH/);
  for (const script of [listServersScript(), listServersScript({ jobsDir: '/home/node/.jobs', logLines: 20 })]) {
    assert.equal(spawnSync('sh', ['-n'], { input: script }).status, 0, script.slice(0, 200));
  }
  assert.match(listServersScript({ jobsDir: '/home/node/.jobs/' }), /grep -qF '\/home\/node\/\.jobs\/'/);
  assert.throws(() => listServersScript({ jobsDir: '.jobs' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => listServersScript({ logLines: -1 }), { code: 'INVALID_ARGUMENT' });
  const [withLog] = parseServerList(`boot\tx\t1\t100\nport\t5400\t0.0.0.0\t9\t8\t1\t\t${b('/a/dev.log')}\t${b('npm run dev')}\t0\t${b('/a/dev.err')}\t${b('ready\n')}`).servers;
  assert.deepEqual([withLog.output, withLog.errors, withLog.log], ['/a/dev.log', '/a/dev.err', 'ready\n']);
});

test('writeFile says whether it created the file or replaced it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'write-')).replaceAll('\\', '/');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async command => {
    const done = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
    return { exit_code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr, truncated: false };
  };
  assert.equal(await writeFile(run, `${dir}/new/a.txt`, 'one'), 'created');
  assert.equal(await writeFile(run, `${dir}/new/a.txt`, 'two'), 'replaced');
  assert.equal(readFileSync(`${dir}/new/a.txt`, 'utf8'), 'two');
  await assert.rejects(writeFile(run, `${dir}/new`, 'x'), { code: 'IS_DIRECTORY' });
});

test('job scripts are valid shell, carry the command as base64, and their reports parse', () => {
  const run = runJobScript({ id: 'j-1', command: "pkill -f 'zz unique'; npm run dev", cwd: '/home/node/my app', alsoReport: ['j-0'] });
  assert.doesNotMatch(run, /why=port/, 'an open port never ends the wait');
  for (const script of [run, runJobScript({ id: 'j-2', command: 'ls', cwd: '/', waitSeconds: 0 }), jobStatusScript(['j-1', 'j-0'])]) {
    assert.equal(spawnSync('sh', ['-n'], { input: script }).status, 0, script.slice(0, 200));
  }
  assert.ok(!run.includes('zz unique') && !run.includes('npm run dev'), 'the command never appears as text');
  assert.match(run, /cd '\/home\/node\/my app' \|\| exit 1/);
  assert.match(run, /report 'j-0' ''/);
  assert.throws(() => runJobScript({ id: '../x', command: 'ls', cwd: '/' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => runJobScript({ id: 'x', command: 'ls', cwd: '/', waitSeconds: -1 }), { code: 'INVALID_ARGUMENT' });
  const b = text => Buffer.from(text).toString('base64');
  const reports = parseJobReports([
    `job\tj-1\trunning\t\t4121\twaited\t5173,\t12\t0\t${b('VITE ready\n')}\t\t/home/node/.cache/agent37-kit/jobs/j-1.out\t/home/node/.cache/agent37-kit/jobs/j-1.err`,
    `job\tj-0\tfinished\t2\t4000\t\t\t0\t5\t\t${b('oops\n')}\t/a.out\t/a.err\t`,
    `job\tj-9\tgone\t\t3999\t\t\t0\t0\t\t\t/b.out\t/b.err`,
    `job\tj-8\tfinished\t0\t3998\t\t5174,\t3\t0\t${b('ok\n')}\t\t/c.out\t/c.err\t1`,
  ].join('\n'));
  assert.deepEqual(reports.map(r => [r.id, r.state, r.exitCode, r.handedOff, r.ports, r.leftRunning]), [
    ['j-1', 'running', undefined, 'waited', [5173], false], ['j-0', 'finished', 2, undefined, [], false],
    ['j-9', 'gone', undefined, undefined, [], false], ['j-8', 'finished', 0, undefined, [5174], true],
  ]);
  assert.equal(reports[0].stdout, 'VITE ready\n');
  assert.equal(reports[1].stderr, 'oops\n');
});

test('the real job report runs and parses: a finished job and one that is gone', () => {
  const home = mkdtempSync(join(tmpdir(), 'jobs-'));
  try {
    const jobs = join(home, '.cache', 'agent37-kit', 'jobs');
    execFileSync('sh', ['-c', `mkdir -p "$1" && cd "$1" && printf 'hello\\n' > a.out && : > a.err && echo 3 > a.code && echo 99999 > a.pid && : > b.out && : > b.err && echo 99998 > b.pid`, 'sh', jobs.replaceAll('\\', '/')]);
    const run = spawnSync('sh', [], { input: jobStatusScript(['a', 'b']), env: { ...process.env, HOME: home.replaceAll('\\', '/') }, encoding: 'utf8' });
    const [a, b] = parseJobReports(run.stdout);
    assert.deepEqual([a?.id, a?.state, a?.exitCode, a?.stdout, a?.pid], ['a', 'finished', 3, 'hello\n', 99999], run.stdout + run.stderr);
    assert.deepEqual([b?.id, b?.state, b?.exitCode], ['b', 'gone', undefined]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a job that ends but leaves something running says so and keeps its files', { skip: process.platform === 'win32' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'jobs-'));
  const env = { ...process.env, HOME: home };
  const reportOf = script => parseJobReports(spawnSync('sh', [], { input: script, env, encoding: 'utf8' }).stdout)[0];
  let left;
  t.after(() => {
    if (left?.pid) spawnSync('sh', ['-c', `kill -- -${left.pid}`]);
    rmSync(home, { recursive: true, force: true });
  });
  const plain = reportOf(runJobScript({ id: 'plain', command: 'echo hi', cwd: home, waitSeconds: 10 }));
  assert.deepEqual([plain.state, plain.exitCode, plain.stdout, plain.leftRunning], ['finished', 0, 'hi\n', false]);
  left = reportOf(runJobScript({ id: 'left', command: 'sleep 30 & echo started', cwd: home, waitSeconds: 10 }));
  assert.deepEqual([left.state, left.exitCode, left.stdout, left.leftRunning], ['finished', 0, 'started\n', true]);
  // Cleanup keeps a job that left something running, however many newer jobs there are.
  for (let i = 0; i < 21; i++) reportOf(runJobScript({ id: `n${i}`, command: 'true', cwd: home, waitSeconds: 10 }));
  const jobs = readdirSync(join(home, '.cache', 'agent37-kit', 'jobs'));
  assert.ok(jobs.includes('left.out'), 'the left-running job keeps its log');
  assert.ok(!jobs.includes('plain.out'), 'an old finished job is cleaned up');
});

const hasSs = process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v ss']).status === 0;
test('startServerScript waits for the port, or says the server stopped', { skip: !hasSs }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'start-'));
  const pids = [];
  t.after(() => {
    for (const pid of pids) spawnSync('sh', ['-c', `kill -- -${pid} 2>/dev/null; kill ${pid} 2>/dev/null`]);
    rmSync(dir, { recursive: true, force: true });
  });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const serve = `require('http').createServer((q, s) => s.end('ok')).listen(${port})`;
  const up = spawnSync('sh', [], { input: startServerScript({ command: [process.execPath, '-e', serve], cwd: dir, log: `${dir}/up.log`, port, waitSeconds: 20 }), encoding: 'utf8' });
  pids.push(Number(up.stdout.trim()));
  assert.equal(up.status, 0, up.stderr);
  const down = spawnSync('sh', [], { input: startServerScript({ command: ['sh', '-c', 'echo broken; exit 1'], cwd: dir, log: `${dir}/down.log`, port: port + 1, waitSeconds: 20 }), encoding: 'utf8' });
  assert.equal(down.status, START_SERVER_EXIT.stopped);
  assert.match(down.stderr, /stopped before it listened[\s\S]*broken/);
});

test('an instance without files makes no file server request, and copying instance.ts needs no file server', () => {
  const box = new Agent37Instance({ api: new Agent37Api('k'), id });
  assert.equal(box.files, undefined);
  const source = readFileSync(new URL('../src/instance.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from '\.\/client\/file-(api|server)\.js'/);
});

test('update leaves a stopped instance stopped; resize waits for a host move', async t => {
  const box = new Agent37Instance({ api: new Agent37Api('k'), id });
  const stopped = { id, status: 'stopped' };
  const calls = mock(t, { id, status: 'stopped', image_digest: 'sha256:x' }, { ...stopped, template: 'agent37-base' },
    { id, status: 'updating', resources: { cpu: 2, memory: 4, disk: 20 } }, { id, status: 'running' }, { id, status: 'running' });
  assert.equal((await box.update()).status, 'stopped');
  assert.deepEqual(calls.map(c => c.method + ' ' + c.url), [`POST ${control}/${id}/update`, `GET ${control}/${id}`], 'no start');
  assert.equal((await box.resize({ disk: 20 })).status, 'running');
});

test('a template build whose start was refused is retried as a new build', async t => {
  const api = new Agent37Api('k');
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const build = n => ({ id: `b${n}`, upload_url: `https://upload.example/b${n}` });
  const calls = mock(t, build(1), [503, { error: { code: 'try_again' } }], build(2), {},
    { status: 'succeeded', offset: 0 }, { name: 'site', scope: 'workspace', status: 'ready', revision: 1 });
  await api.buildTemplate({ name: 'site', context: Buffer.from('x') });
  assert.deepEqual(calls.map(c => c.method + ' ' + c.url.replace('https://api.agent37.com/v1', '')), [
    'POST /template-builds', 'POST /template-builds/b1/start', 'POST /template-builds', 'POST /template-builds/b2/start',
    'GET /template-builds/b2/logs?offset=0', 'GET /templates/site',
  ]);
});
