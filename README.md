# agent37-kit

Tested code for running **your own agent on your server, working inside [Agent37](https://www.agent37.com/docs) sandboxes**. Agent37 instances are Linux machines in the cloud that keep their disk, sleep when idle and wake in a second or two. The case this was built and tested for is an AI app builder: a model writes code in an instance, and your users watch a live preview in an iframe.

It's a reference, not a package. There's nothing to install: copy the files you need into your project and make them yours. It works from any framework (Vercel AI SDK, LangChain, a plain backend), with an optional adapter for [Mastra](https://mastra.ai).

Coding agents: start with [AGENTS.md](AGENTS.md).

## A first look

```ts
import { Agent37Instance } from './lib/agent37/instance.js';

const box = await Agent37Instance.create({ workingDirectory: '/home/node/app' });
await box.writeFile('index.html', '<h1>Hello</h1>');
await box.exec('python3 -m http.server 8000 > server.log 2>&1 &');
const link = await box.url(8000);   // a private link that works in an iframe
await box.sleep();                  // only the disk is billed until the next request
```

Save `await box.id()` with your own record, and come back later with `new Agent37Instance({ id })`. The key goes in `AGENT37_API_KEY`, on your server only.

## Take only what you need

Copy the files of the pieces you want, keeping their places relative to each other (they import each other by relative path). Each row adds to the base.

| Piece | Files (under `src/`) | Read |
| --- | --- | --- |
| **The base:** commands, files, links, settings, servers | `errors.ts`, `instance.ts`, `client/api.ts`, `client/files.ts`, `client/edit-script.ts`, `client/shell.ts`, `client/background.ts`, `client/servers.ts` | [The instance](guides/instance.md) |
| **Jobs:** commands that move to the background instead of stalling | `client/jobs.ts` | [Processes](guides/processes-hooks-and-sleep.md#commands-that-dont-end-jobs) |
| **File server:** big files over HTTPS instead of exec | `client/file-api.ts`, `client/file-server.ts` | [Files](guides/files-without-a-file-api.md) |
| **Cloud builds** of your own template | `client/pack.ts` | [Custom templates](guides/custom-templates.md) |
| **Mastra** adapter | `mastra/` (needs `@mastra/core`) | [The instance](guides/instance.md#mastra) |
| The shell scripts on their own | `scripts.ts` | [Showing an instance](guides/showing-an-instance.md) |

Leaving out `client/background.ts` (named processes) or `client/servers.ts` (the server finder) works too: delete the methods in `instance.ts` that use them. The file server's `install` mode starts it as a named process, so it needs `client/background.ts`. The base needs Node.js 22.18 or newer and nothing else.

## Questions the guides answer

- **How do I put a live preview in my page?** [Preview links](guides/preview-links.md)
- **How do I run a dev server, and keep it after a restart?** [Processes, boot hooks and sleep](guides/processes-hooks-and-sleep.md)
- **How do I show files, processes and logs in my UI without it being slow?** [Showing an instance](guides/showing-an-instance.md)
- **How big can a command or a file be, and what happens when a request fails?** [Limits and retries](guides/limits-and-retries.md)
- **How do files get in and out, small and big?** [Files](guides/files-without-a-file-api.md)
- **What can the model's code reach, and how do I keep secrets out?** [Untrusted code](guides/untrusted-code.md)
- **How do I build my own image?** [Custom templates](guides/custom-templates.md)
- **How should a platform with many projects use all this?** [Platform patterns](guides/platform-patterns.md)

Why things are the way they are, and what's planned, is in [DECISIONS.md](DECISIONS.md). Agent37's own API reference is at [agent37.com/docs/agents-api](https://www.agent37.com/docs/agents-api/overview.md); the code links the page behind each call.

## Examples

Three Mastra agents on an instance:

- [`mastra-workspace.ts`](examples/mastra-workspace.ts): Mastra's own workspace tools, nothing custom.
- [`workspace-plus-tools.ts`](examples/workspace-plus-tools.ts): the same, plus two small tools to start a server and show a preview.
- [`own-tools.ts`](examples/own-tools.ts): a tool set of its own, [`tools/builder-tools.ts`](examples/tools/builder-tools.ts), one opinionated way to do it, there to read and copy.

They send the model through Agent37's own LLM router (`examples/shared.ts`), so one key covers everything. Run one with `npm install && npm run build`, then `node examples/mastra-workspace.ts`.

## License

Everything except `src/mastra/` and `test/` is [MIT No Attribution](LICENSE): copy it without any notice. Those two folders contain code from Agent37's [`mastra-agent37`](https://github.com/agentrohit37/mastra-agent37) and are MIT, with the notice in their own `LICENSE` files. This is not an official Agent37 or Mastra project.
