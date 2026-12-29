# The instance

`Agent37Instance` is one Agent37 instance and everything you do with it. `Agent37Api` covers the calls that aren't about one instance: listing them, templates, usage. This page is the tour; each section links the guide with the details.

## Create, find again, delete

```ts
const box = await Agent37Instance.create({ workingDirectory: '/home/node/app' });
const id = await box.id();                    // save this with your own record

const again = new Agent37Instance({ id });    // later, from any server process
await again.delete();
```

`create()` takes everything Agent37 sets at creation: `template`, `type`, `region`, `resources`, `autoSleep`, `idleTimeoutSeconds`, `autoDeleteSeconds`, `network`, `instanceEnv`, `budget`, `metadata`, `name` ([Agent37's reference](https://www.agent37.com/docs/agents-api/instances/create.md)). If the instance was made but didn't get ready, the error's `details.instanceId` names it: it exists and is billed, so delete it or try again.

## Commands

```ts
const out = await box.exec('npm install', { timeoutSeconds: 300 });
console.log(out.exit_code, out.stdout);
```

A sleeping instance wakes and a stopped one starts first. A dropped connection or a refused request is handled so the command runs exactly once. A failing command is a normal result, not an error. More in [limits and retries](limits-and-retries.md).

For a model's shell tool, where a command may never end, run it as a job instead (`runJobScript` in `client/jobs.ts`): it moves to the background after a wait, and says when it ended but left a server running ([jobs](processes-hooks-and-sleep.md#commands-that-dont-end-jobs)).

## Files

```ts
await box.writeFile('src/App.jsx', code);                                  // lands whole, any size; 'created' or 'replaced'
await box.editFile('src/App.jsx', [{ oldText: 'Hello', newText: 'Hi' }]);  // only the change travels
const text = await box.readFile('package.json', 'utf8');
await box.writeFiles([{ path: 'a.txt', content: 'a' }, { path: 'b.txt', content: 'b' }]);   // six at a time
```

These work through exec on any image with `sh`, GNU coreutils, `find` and `gzip` (`node` for `editFile`). A reader never sees half a file. For big files, the optional file server moves whole reads, writes and folder downloads onto one HTTPS request each:

```ts
import { fileServer } from './lib/agent37/client/file-api.js';

const box = await Agent37Instance.create({ files: fileServer({ mode: 'install' }) });
```

Exec stays the fallback whenever the server doesn't answer. Both are in [files](files-without-a-file-api.md).

## Servers

Two ways, and you can use both:

```ts
// Plain: start it like in a terminal, find it later by its port.
await box.exec('npm run dev > dev.log 2>&1 &');
const { servers } = await box.listServers();   // port, command, folder, log, start time

// Named: the kit remembers it, waits for its port, and starts it again after a reboot.
await box.startProcess('web', 'npm run dev', { port: 5173, restartOnBoot: true });
```

Which to pick, and what each costs, is in [processes, boot hooks and sleep](processes-hooks-and-sleep.md).

## Views

`listFiles(dir)` lists a folder tree in one exec. `runTogether({ … })` runs several scripts in one exec and gives each its own result, so a panel with files, servers and a log costs one round trip. See [showing an instance](showing-an-instance.md).

## Links

```ts
const link = await box.url(5173);   // link.url is a secret; link.maskedUrl is safe to log or show a model
```

A link works inside an iframe on your site, and the same one is reused until half its life is gone. The kit never makes one for 3737, 7681, 22022 or 22023, and `allowPorts` narrows it to your app's ports. `publicUrl(port)` makes a URL anyone can open, for webhooks, and `revokePublicUrl(port)` takes it away. See [preview links](preview-links.md).

## Settings, lifecycle and money

- `info()`: everything Agent37 knows about the instance. Reading it doesn't wake it.
- `configure({ autoSleep, idleTimeoutSeconds, network, env, metadata, … })`: settings apply within a minute; a new `env` reaches processes on the next start, restart, update or resize of CPU or memory.
- `sleep()`, `stop()`, `start()`, `restart()`, `delete()`.
- `resize({ cpu, memory, disk })`, `update(template?)`, `fork()`, `snapshot(name)`. `resize`, `update`, `restart`, `start` and `fork` wait until the instance runs; an `update` of a stopped instance leaves it stopped, on the new image.
- `metrics()`: CPU, memory and disk history, for charts.
- `budget()` and `setMonthlyBudget()`: what the instance may spend on Agent37's own model, $0 a month by default ([untrusted code](untrusted-code.md)).

## Errors

Every error is an `Agent37Error` with a `code`: `INVALID_ARGUMENT`, `API_ERROR` (with Agent37's `details.status` and `details.code`), `CONNECTION_FAILED`, `NOT_FOUND`, `PORT_IN_USE` and the others listed in `src/errors.ts`. Match on the code, not the message. Messages never contain your key or a command's text.

## The whole API

Every instance has its client as `box.api`, or make one with `new Agent37Api(process.env.AGENT37_API_KEY)`:

```ts
const mine = await api.list({ metadata: { app: 'builder' } });   // filtered here: the API has no filter
const template = await api.buildTemplate({ name: 'my-builder', context: await packFolder('templates/builder') });
const spent = await api.usage({ from: '2026-12-01' });
```

Each method links the Agent37 docs page it calls.

## Mastra

```ts
import { Agent37Sandbox } from './lib/agent37/mastra/index.js';

const sandbox = new Agent37Sandbox({ allowPorts: [5173] });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```

An agent with that workspace gets Mastra's own tools (`execute_command`, `read_file`, `write_file`, `edit_file`, `list_files`, `grep`) on the instance. `sandbox.instance` is the same instance as an `Agent37Instance`, for servers, links and settings. Only this folder needs `@mastra/core`.
