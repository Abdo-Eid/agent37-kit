# agent37-kit

[Agent37](https://www.agent37.com/docs) gives you Linux machines in the cloud, called instances, that keep their disk, sleep when idle and wake in a second or two. Instances are general Linux sandboxes: the default template runs no agent, and others run one (Hermes, OpenClaw) that lives in an instance for days. This kit is a base for one use: **your own agent, running on your server, that works inside Agent37 instances**. The case it was tested for is an AI app builder inside a platform: a model writes the code, your users watch a live preview in an iframe, and most projects sit idle.

It gives you tested pieces and leaves the product decisions (framework, tool names, folder layout, which ports to show) to you. `Agent37Instance` is one instance and everything you do with it, and `Agent37Api` is the whole HTTP API for what isn't one instance: listing instances, templates, usage. Neither depends on an agent framework, so they work from the Vercel AI SDK, LangChain, [Mastra](https://mastra.ai) or a plain backend. For Mastra there is an adapter, in `src/mastra/`, that lets Mastra's own workspace tools work on an instance. The examples show three ways to put a Mastra agent on an instance, and the guides explain what we measured and why the code does what it does.

It is a reference, not a package: there is nothing to install. Read the guides, then copy the code you want into your own project and change it to fit. This is not an official Agent37 or Mastra project. It started from Agent37's example [`mastra-agent37`](https://github.com/agentrohit37/mastra-agent37) (MIT) and from an earlier app-builder prototype on the Agent37 API. Agent37's own reference is at [agent37.com/docs/agents-api](https://www.agent37.com/docs/agents-api/overview.md); the code links the page behind each call.

## Use it in your project

Copy the files you need into any folder of your project; this README uses `lib/agent37/`. The files import each other by relative path, so keep them in the same places relative to one another: `instance.ts` and `errors.ts` side by side, with `client/` next to them.

- `src/errors.ts`, `src/instance.ts` and `src/client/`: the base. Node.js 22.18 or newer, no dependencies. MIT No Attribution: you don't need to copy a license file or keep a notice.
- `src/mastra/`: the Mastra adapter. Needs `@mastra/core`. It contains code from Agent37's example and is MIT, so keep its `LICENSE` file with it.
- `src/scripts.ts`: only if you want the shell scripts behind the classes, to compose your own views.

From then on the copy is your code: rename, trim and change it as you like.

Your Agent37 API key goes in `AGENT37_API_KEY`, on your server only. Then:

```ts
import { Agent37Instance } from './lib/agent37/instance.js';

const box = await Agent37Instance.create({ workingDirectory: '/home/node/app' });
await box.writeFile('index.html', '<h1>Hello</h1>');
await box.startProcess('web', 'exec python3 -m http.server 8000 --bind 0.0.0.0', { port: 8000, restartOnBoot: true });
const link = await box.url(8000);   // works in an iframe; link.url is a secret, link.maskedUrl is safe to log
await box.sleep();                  // only the disk is billed now; the next request wakes it
// later: new Agent37Instance({ id: savedId }), or box.delete()
```

Save `await box.id()` with your own record: it is how you find the instance again.

## Agent37Instance

**Commands.** `exec(command, { cwd, timeoutSeconds })` runs a shell command and returns its exit code and output. If the instance is asleep it wakes, if it was stopped it is started, and a request Agent37 refused or a dropped connection is handled so the command runs exactly once ([limits and retries](guides/limits-and-retries.md)).

**Files.** `writeFile`, `writeFiles`, `readFile` and `editFile` work without Agent37's file API, on any image with `sh`, GNU coreutils and `find`, and `gzip` (`node` for `editFile`; see [what your image needs](guides/custom-templates.md#what-your-image-needs-for-this-repos-code)). A write lands whole, so a dev server never sees half a file, and `editFile` runs in the instance, so only the changes travel ([files without a file API](guides/files-without-a-file-api.md)). For big files, `fileApi: 'install' | 'baked'` moves whole-file reads and writes, and `downloadFolder()`, onto the kit's own small file server on the instance, one HTTPS request each, with exec as the fallback.

```ts
await box.editFile('src/App.jsx', [{ oldText: 'Hello', newText: 'Hi' }]);
```

**Processes.** `startProcess(name, command, { cwd, port, restartOnBoot })` starts something that keeps running after the request, like a dev server, and with a port returns only once the port answers. `restartOnBoot` uses Agent37's boot hook (a script its images run on every boot) to start it again after a restart. `processStatus`, `processLogs`, `ensureProcess` and `stopProcess` work by the same name, and `listProcesses()` reports them all in one quick exec ([processes, boot hooks and sleep](guides/processes-hooks-and-sleep.md)).

**Views.** `listFiles(dir)` lists a folder tree in one exec, and `runTogether({ ... })` runs several scripts in one exec with a result for each, so a panel showing processes, files and a log costs one round trip ([showing an instance in your UI](guides/showing-an-instance.md)). For live memory and disk meters, add `free` and `df` to that same exec (they report the container's own numbers); `metrics()` reads Agent37's history of CPU, memory and disk without an exec, for charts.

**Links.** `url(port)` makes a private browser link for a port. By default it is an embed link: the secret sits in the hostname, so the page works inside an iframe on your site. It never links 3737 (the instance's own API port), 7681 (the base image's writable terminal), 22022 or 22023 (platform terminals). `allowPorts` narrows the ports further, and `urlStore` lets several server processes share one link per port ([preview links](guides/preview-links.md)). `publicUrl(port)` and `revokePublicUrl(port)` handle URLs anyone can open, for webhooks.

**Settings and lifecycle.** `info()` returns everything Agent37 knows about the instance. `configure({ autoSleep, idleTimeoutSeconds, network, env, metadata, … })` changes settings, including a network allowlist of domains; a new `env` reaches processes on the next start, restart, update, or resize of CPU or memory. `resize`, `update` (move to a new template revision), `restart`, `start` and `fork` wait until the instance runs (an `update` of a stopped instance leaves it stopped, on the new image); `stop`, `sleep`, `snapshot` and `delete` don't wait for that. `budget()` and `setMonthlyBudget()` cover what the instance may spend on Agent37's managed model, which is $0 a month by default ([untrusted code](guides/untrusted-code.md)).

Everything you set at create goes through `Agent37Instance.create({ template, type, region, resources, autoSleep, idleTimeoutSeconds, autoDeleteSeconds, network, instanceEnv, budget, metadata, name })` ([Agent37's create reference](https://www.agent37.com/docs/agents-api/instances/create.md)).

## Agent37Api

The workspace-level calls live on the client. Every `Agent37Instance` has one as `box.api`, or make one with `new Agent37Api(process.env.AGENT37_API_KEY)`.

```ts
const mine = await api.list({ metadata: { app: 'builder' } });   // filtered here: the API has no filter
const template = await api.buildTemplate({ name: 'my-builder', context: await packFolder('templates/builder') });
await api.deleteTemplate('old-template');
const spent = await api.usage({ from: '2026-12-01' });
```

Errors are `Agent37Error`, with a `code` (`INVALID_ARGUMENT`, `API_ERROR`, `NOT_FOUND`, …) and, for API errors, Agent37's status and error code in `details`. Messages never contain your key or a command's text.

## Mastra: src/mastra/

```ts
import { Agent37Sandbox } from './lib/agent37/mastra/index.js';

const sandbox = new Agent37Sandbox({ allowPorts: [5173] });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```

`Agent37Sandbox` implements Mastra's sandbox contract and `sandbox.filesystem` its filesystem contract, so an agent with that workspace gets Mastra's built-in tools (`execute_command`, `read_file`, `write_file`, `edit_file`, `list_files`, `grep`) on the instance. `sandbox.instance` is the same instance as an `Agent37Instance`, for processes, links and settings. This entry point is the only part that needs `@mastra/core`.

## Examples

The examples use Mastra. All three send the model through Agent37's own OpenAI-compatible LLM router as a plain Mastra model config (`examples/shared.ts`), so one key covers everything. To run one, clone this repo, then `npm install && npm run build`, set `AGENT37_API_KEY`, and run `node examples/mastra-workspace.ts`.

- [`mastra-workspace.ts`](examples/mastra-workspace.ts): Mastra's built-in workspace tools on an `Agent37Sandbox`, nothing custom.
- [`workspace-plus-tools.ts`](examples/workspace-plus-tools.ts): Mastra's tools plus two small tools of its own, one to start a server and one to show a preview, using `sandbox.instance`.
- [`own-tools.ts`](examples/own-tools.ts): no Mastra workspace; five tools of its own from [`tools/builder-tools.ts`](examples/tools/builder-tools.ts) (`shell`, `start_server`, `edit_file`, `write_file`, `open_preview`). That file is one opinionated tool set (paths stay in one folder, servers restart on boot, only those servers get previews, the model sees links only masked), there to read and copy.

## Guides

[DECISIONS.md](DECISIONS.md) records why the kit is built this way and what is planned, with what would trigger each item. The guides show what can be done; take only what your product needs.

Start with [patterns for a builder platform](guides/platform-patterns.md): keeping the project-to-instance mapping, forking a prepared instance for new projects in about 2 s, putting idle projects to sleep, one chat turn at a time, checkpoints, and what Agent37 could add. Then:

- [Showing an instance in your UI](guides/showing-an-instance.md): one exec per view, measured at 0.9 s against 7.2 s for a chain of requests; optional usage meters in the same exec.
- [Limits and retries](guides/limits-and-retries.md): what fits in one request, what to repeat, and why round trips are the real cost.
- [Files without a file API](guides/files-without-a-file-api.md)
- [Preview links](guides/preview-links.md): links in iframes, links as passwords, linking only your app's ports.
- [Processes, boot hooks and sleep](guides/processes-hooks-and-sleep.md)
- [Untrusted code and platform tokens](guides/untrusted-code.md): what code in the instance can reach, and how to keep Agent37's tokens out of it.
- [Custom templates](guides/custom-templates.md): what to build FROM, what agent images run on their own, what your image needs, and moving instances to a new revision. [`templates/builder`](templates/builder) is a template without the browser terminal, with a second user for untrusted code.

## Tests

```bash
npm test             # unit tests against a mocked API, no network
npm run test:live    # against the real API (needs AGENT37_API_KEY); LIVE_BUILD=1 also cloud-builds a template
```

The live tests create instances tagged `{ purpose: 'mastra-test' }` that Agent37 deletes after an hour asleep, delete them at the end, and log their IDs to `test-instances.log`. They cover commands, files, processes and the boot hook, links, sleep and wake, settings and the network allowlist, budgets, restart, resize, update, snapshot, Mastra's tools through the sandbox, and the example tools.

## Layout

```text
src/
  instance.ts        Agent37Instance
  errors.ts          Agent37Error
  client/            the HTTP client (api.ts) and the shell scripts the classes send
  scripts.ts         those scripts, for building your own
  mastra/            Agent37Sandbox, Agent37Filesystem (needs @mastra/core)
examples/            Mastra agents on top; tools/ holds the example tool set
guides/              measured behaviour and the reasons behind the code
templates/builder/   a custom template without the browser terminal
test/                unit tests (mocked API) and live tests
```

## License

Everything except `src/mastra/` and `test/` is [MIT No Attribution](LICENSE): copy it with no notice. `src/mastra/` and `test/` contain code from Agent37's `mastra-agent37` and are MIT, with Agent37's copyright notice in their own `LICENSE` files.
