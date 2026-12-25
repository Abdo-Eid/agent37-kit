# AGENTS.md

For a coding agent that copies this kit into a project, or changes the kit itself. People start at [README.md](README.md).

## What this repo is

Reference TypeScript for driving Agent37 instances from your own server. Nothing is installed: a project copies files and owns them. The base (`src/errors.ts`, `src/instance.ts`, `src/client/`) has no dependencies. `src/mastra/` is an optional adapter that needs `@mastra/core`.

## Copying it into a project

- **Which files:** the table in [README.md](README.md#take-only-what-you-need), built from the real imports. Copy one row's files plus the base, and keep their places relative to each other.
- **Trim freely:** a project that doesn't use named processes can drop `client/background.ts` and the process methods of `Agent37Instance`; the same for `client/servers.ts` and `listServers`.
- **Documented isn't required:** the guides show what's possible (meters, the file server, boot restarts). Take what the product needs.
- **Later fixes:** sync only the files the project kept. [DECISIONS.md](DECISIONS.md) says why each piece is built the way it is.

## Rules that matter in any copy

- The Agent37 API key and your model's keys stay on your server, never in an instance. A secret the app itself needs goes in through the instance's `env` at create, never through a command's text: other Linux users in the instance can read a running command in `/proc`. Anything running as the default user, the model's commands included, can read that `env` too ([untrusted code](guides/untrusted-code.md)).
- Create links only for ports your app serves. The kit refuses 3737, 7681, 22022 and 22023 whatever you allow ([preview links](guides/preview-links.md)).
- One exec is one round trip (0.25 to 0.9 s). Batch what a view needs into one with `runTogether` ([showing an instance](guides/showing-an-instance.md)).
- Match errors on `Agent37Error.code` (and `details.status`, `details.code`), never on message text.

## Where to find what

| Task | Look in |
| --- | --- |
| Commands, files, links, settings, lifecycle | `src/instance.ts`, [guides/instance.md](guides/instance.md) |
| Any Agent37 HTTP call | `src/client/api.ts` (each method links its docs page) |
| Files over exec (write, read, edit, list) | `src/client/files.ts`, [guides/files-without-a-file-api.md](guides/files-without-a-file-api.md) |
| Servers: named processes or plain `&` | `src/client/background.ts`, `src/client/servers.ts`, [guides/processes-hooks-and-sleep.md](guides/processes-hooks-and-sleep.md) |
| Commands that may not end (a shell tool) | `src/client/jobs.ts`, used by `examples/tools/builder-tools.ts` |
| The file server on port 3737 | `src/client/file-api.ts` (client and add-on), `src/client/file-server.ts` (the server itself) |
| Mastra's sandbox and filesystem | `src/mastra/` |
| An example tool set for an app builder | `examples/tools/builder-tools.ts` |
| Measured platform behaviour | the guides, each with a "Measured" section |
| Why it's built this way, what's next | [DECISIONS.md](DECISIONS.md) |

## Changing the kit

- Read the platform's docs before claiming it can't do something, and measure where the docs are silent. Record measurements in the guide that uses them, with the date.
- **File server:** after changing the text in `src/client/file-server.ts`, bump `FILE_SERVER_VERSION` (installed servers update only on a new version) and run `npm run build`, which regenerates `templates/builder/file-server.cjs`. The server text has no backticks and no `${`.
- **Licenses:** the base is MIT No Attribution; `src/mastra/` and `test/` are MIT. Never move code from those two folders into the base, and never copy code from Agent37's repositories into it.
- **Keep features** unless something better replaces them.

## Tests

```bash
npm test             # build, then unit tests against a mocked API: no network
npm run test:live    # the real API (needs AGENT37_API_KEY); LIVE_BUILD=1 also cloud-builds a template
```

Live tests create instances tagged `{ purpose: 'agent37-kit-test' }` or `{ purpose: 'mastra-test' }`, delete them at the end, and log their IDs to `test-instances.log`; Agent37 deletes any left behind after an hour asleep. They cost money and bandwidth: prefer the unit tests and one small live check of what changed, and run live suites one file at a time.

## Layout

```text
src/
  instance.ts        Agent37Instance: one instance and everything you do with it
  errors.ts          Agent37Error
  client/            the HTTP client (api.ts), the scripts the instance sends, the file server
  scripts.ts         those scripts, for building your own views
  mastra/            Agent37Sandbox and Agent37Filesystem (needs @mastra/core)
examples/            Mastra agents; tools/ holds an example tool set
guides/              how to use each part, with what was measured
templates/builder/   a custom template: no browser terminal, a second user, the file server baked in
test/                unit tests (mocked API) and live tests
```
