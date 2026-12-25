# Decisions and what's next

Why the kit is the way it is, and what we chose not to build yet. Each entry says what was decided, why, what was turned down, and what would make us change it. The guides hold the measurements; this file links them. Dates are when the decision was made.

## Documented is not required

The guides show what can be done and the cheapest way to do it: usage meters, a status panel, preview links, a file server, boot restarts. That doesn't mean an app should do all of it. Different platforms need different things, and several of these were built only to prove they work. Take what your product needs and leave the rest out. Each piece works without the others, and the base stays small so that leaving things out costs nothing.

## How the kit is shaped

### Reference code, not a package (2026-12-24)

- **Decided:** there is nothing to install. People copy `src/errors.ts`, `src/instance.ts`, `src/client/` (and `src/scripts.ts` if they want the scripts) into their own project and change them to fit.
- **Why:** every platform has its own rules (folder layout, tool names, which ports to show). A package would either force ours or grow options for everyone's.
- **Turned down:** an npm package with peer dependencies.
- **Would change if:** several projects copy the same code unchanged and keep asking for updates.

### A neutral base, examples on top (2026-12-24)

- **Decided:** `Agent37Instance` and `Agent37Api` know nothing about agent frameworks or tool names. The Mastra adapter (`src/mastra/`) and the example tool set (`examples/tools/`) are optional layers.
- **Why:** the first version took its names (`start_server`, `open_preview`) from a prototype. A base others build on must not carry one product's opinions.
- **Turned down:** shipping the example tools as the API.

### Only the latest Mastra (2026-12-24)

- **Decided:** the adapter targets the current `@mastra/core` only.
- **Why:** reference code is read and copied, so supporting old versions only adds branches nobody copies.

### License split (2026-12-24)

- **Decided:** everything except `src/mastra/` and `test/` is MIT No Attribution, so a copy needs no notice. `src/mastra/` and `test/` still contain code from Agent37's `mastra-agent37` example and stay MIT with Agent37's notice, in their own `LICENSE` files.
- **Why:** the base's request code was rewritten so that none of the example's code is left in it. That lets a project copy the base without a license file.
- **Rule:** don't copy code from Agent37's repositories into the base, including their gateway's file routes. Read them for behaviour, write from the documented contract, and run a line-overlap check against the source afterwards.

## Commands and files

### Files through exec, written whole (2026-12-23)

- **Decided:** by default every file operation is a shell command sent through exec, so it works on every image with the tools it needs (the file API below is the exception). A write goes to a hidden `.agent37-<uuid>` file beside the target and is renamed over it. It keeps the old file's mode and follows a symlink to its target. An edit sends only the changes and applies them in the instance.
- **Why:** a rename is instant, so a dev server never reads half a file and a failed upload never damages the old one ([files without a file API](guides/files-without-a-file-api.md)).
- **Cost:** base64 and the exec limits. Writes go in 448 KiB pieces, reads in 360 KiB pieces, and one edit carries at most about 700 KB of changes. The file API below removes most of that where it's set up.

### Exec retries (2026-12-23)

- **Decided:** a dropped connection or a `504` is resent under the same exec `name`, so Agent37 returns the first run's result instead of running the command twice. Refusals (`try_again`, a failed wake) are retried for about a minute, and a stopped instance is started first ([limits and retries](guides/limits-and-retries.md)).

### A command with a timeout goes through a file (2026-12-24)

- **Decided:** with `timeoutSeconds`, `exec` writes the command to a temp file with the shell's built-in `printf`, then runs `timeout … sh <file>`.
- **Why:** passed as one argument (`timeout sh -c '<command>'`), a command over 128 KB failed, because Linux limits a single argument to that size. A built-in has no such limit.

### Read calls accept a cancel signal (2026-12-24)

- **Decided:** `info`, `metrics`, `budget`, `usage`, `list`, `templates` and the other reads take an optional `AbortSignal`, so a caller can bound a wait.

## Processes

### "Is it running" from `/proc` (2026-12-23)

- **Decided:** a process counts as alive when its process ID still has the start time we saved (`/proc/<pid>/stat`). No port probe is involved.
- **Why:** a process ID can be reused after a restart, and the command line changes when a command `exec`s another program. The start time survives both, and reading it can't hang.
- **Turned down:** checking the port on every look. One hung server made a panel take 7 s ([showing an instance](guides/showing-an-instance.md)).

### Process jobs run in order per name, with error codes (2026-12-24)

- **Decided:** `startProcess`, `restartProcess`, `stopProcess` and `ensureProcess` for one name run one after another on an instance object, and ensures queued back to back share one run. Failures carry codes: `NOT_FOUND` (nothing started under that name), `PORT_IN_USE` and `PROCESS_FAILED`.
- **Why:** an app that used the kit had to keep its own queue (an ensure arrived before a start had finished) and matched on error text. `restartProcess` restarts with the saved command, so a caller doesn't need to know the command.
- **Also:** stopping waits for the whole process group (in `cd app && npm run dev` the shell exits before the server lets go of the port). Log tails are capped at 20 KB, and the port wait ends after a minute even if a server accepts connections and never answers.

## Showing an instance

### One exec per view (2026-12-24)

- **Decided:** a panel loads with one `runTogether` exec, which runs several scripts and returns each one's own result. A refresh happens per change (a reply ended, Refresh pressed), never on a timer.
- **Why:** measured 7.2 s for a typical chain of requests against 0.9 s for one exec ([showing an instance](guides/showing-an-instance.md)). An exec on a timer keeps the instance awake and billed.

### If you show meters: `free` and `df`, not `metrics()` (2026-12-24)

- **Decided:** an app that wants live memory and disk meters adds two lines to the view's exec: `free -b` and `df`. `metrics()` is for history and charts. Most apps can skip meters entirely.
- **Why:** `free` and `df` report the container's own numbers in an exec the view already sends, while `metrics()` is history, sampled about once a minute ([showing an instance](guides/showing-an-instance.md#usage-meters-if-you-want-them-two-more-lines-in-the-same-exec)). `metrics()` exists on `vm` and `performance` instances too; only its memory series is empty there. Agent37's resize docs say it shows the instance's real working set, the number to size against.
- **Corrects:** an earlier recommendation to use `metrics()` for the meters.

### Agent37's sleep timer decides (2026-12-24)

- **Decided:** let auto-sleep (300 s idle) put instances to sleep. Call `sleep()` only when you know nobody needs the instance: a closed project, or a nightly tidy-up.
- **Why:** the timer counts what keeps a project in use, including a preview in a tab the app can't see, and a wrong guess makes the next viewer wait for a wake ([what counts as activity](guides/platform-patterns.md#let-projects-sleep-on-agent37s-timer)).
- **Turned down:** `sleep()` after every reply when "nobody seems to look", and tracking the time of the last command (`lastCommandAt`) to skip a state check. The latter saves 0.25 s and is only right while one server process talks to the instance.
- **See:** "Which calls each situation needs" in [platform patterns](guides/platform-patterns.md): the agent working, a turn starting on a sleeping instance, the user previewing, someone just looking.

### No file-watch stream (2026-12-24)

- **Decided:** no stream from the instance that reports file changes.
- **Why:** almost every change comes from the agent's own tools, and the app already knows when those run, so refresh then. A watcher adds a connection, watch costs on `node_modules`, and keeps the instance awake while it sends.
- **Would change if:** changes made outside the agent's tools (a watcher, a generator, a second user) have to appear live. Then open it only while someone is looking.

### Blocked ports (2026-12-24)

- **Decided:** the client never makes a browser link for 3737, 7681, 22022 or 22023, whatever `allowPorts` says.
- **Why:** those ports are terminals or the instance's own API, and a signed link opens whatever runs on its port without the API key (confirmed by Agent37, 2026-12-25), so apps should also allow only their own ports ([preview links](guides/preview-links.md#link-only-your-apps-ports)).

## Agent37's security model

### The instance is the boundary (2026-12-25)

- **Decided:** the kit rests on Agent37's model, in which the instance is the security boundary, and treats the second Linux user (`runner`) and the file server's secret as hardening on top ([untrusted code](guides/untrusted-code.md#agent37s-model-the-instance-is-the-boundary)).
- **Why:** Agent37 doesn't treat users inside an instance as a boundary, but the hardening costs little and stops a confused or hostile app from rewriting the tools that run it.

## The file API

Exec is slow for big files (measured: writing 5 MB took 30.8 s over exec and 15.5 s over direct HTTP, and reading it took 17.3 s against 5.7 s). Agent37's own file API exists only on agent images, writes in place (readers can see partial sizes mid-write, [gateway#46](https://github.com/agent37-platform/gateway/issues/46)), and has no lock of its own. Live probes on `agent37-base` showed three things. The edge routes `https://{id}.agent37.app` to whatever listens on port 3737 (Agent37's urls page says the bare URL goes to the template's `default_port`, 3737 unless set, and that `agent37-base` has none; our probe on 2026-12-24 reached a server on 3737 there). It checks the API key and doesn't pass it in. It woke a sleeping instance for the request. A 100 MB upload and download each went in one request.

### Our own small server on 3737 (2026-12-24)

- **Decided:** a dependency-free Node program, written fresh from Agent37's documented `/v1/files` contract. It is the same on every image, and the kit holds it as text, like its edit script.
- **Setup:**
  - `fileApi: 'baked' | 'install' | 'off'`, default `off`.
  - `baked`: a template copies the program into `/usr/local/lib/agent37-kit/` (the instance's disk is mounted over `/home/node`, which would hide it) and starts it from its entrypoint on every boot.
  - `install`: the kit writes it to `~/.agent37-kit/` and starts it as a process that restarts on boot.
  - Exec stays the fallback everywhere.
- **Turned down:**
  - Running Agent37's gateway ourselves: it needs a newer Node, brings an agent SDK and a chat API, and would bring back its license notice.
  - Building FROM an agent `-base` image such as `hermes-base`, Agent37's supported way to get their file API on your own template (2026-12-25): much larger, with services that have no login, and its writes land in place (Agent37 calls gateway#46 valid, low priority) ([what to build FROM](guides/custom-templates.md#what-to-build-from)).
  - scp/sftp over SSH, which Agent37 supports on every instance (keys through `POST /v1/ssh-keys`), as the default path: it needs SSH key management per backend and an SSH client in the backend, and gives no signed single-request semantics or folder archive over plain HTTPS. It stays the native choice for very large one-off transfers.
- **Would change if:** Agent37 makes a file API part of its core offering on `agent37-base` and custom templates.

### Signed requests (2026-12-24)

- **Decided:**
  - Each instance has a secret that the backend computes as `HMAC-SHA256(master, instanceId)`, so it never has to be stored. The server keeps it in a file only the default user can read (`~/.agent37-kit/file-secret`, mode 600, in a mode-700 folder).
  - The backend signs each request with that secret: method, path and query, a timestamp and the body's sha256. The server accepts a signature up to 5 minutes old, plus one second per 64 KiB of the upload's declared `Content-Length`, at most one hour in all. The extra time is there because the edge holds an upload until it has all of it (a 115 MB upload at the measured ~385 KB/s would otherwise arrive with an expired signature). For an upload this is safe because the body's sha256 is signed and the length is checked.
  - The signature travels in `Authorization`. Measured: the edge passes `Authorization` (and a `Kit-Auth` header) through untouched and strips every `X-Agent37-*` header, as its docs say.
- **How the secret gets in (2026-12-24, changed twice):** in two halves, and the secret itself never through exec. A second Linux user can read the text of any running exec in `/proc/*/cmdline` (measured), so an exec carrying the secret would show it to `runner` for that moment.
  - One exec, as the default user, writes the secret's sha256 to `~/.agent37-kit/file-claim`. The hash may show in `/proc`; it doesn't reveal the secret. `runner` can't write in that mode-700 folder.
  - Then the backend sends the secret over HTTPS (`PUT /v1/files/secret`). The server compares it with the claim first; on a match it stores the secret and only then removes the claim. A wrong secret leaves the claim in place, so another user can't use it up, and sending the secret that is already stored answers 200, so a retry after a lost answer succeeds.
  - A fork (which starts with its parent's secret), a snapshot and a new master all go the same way: one claim, one request.
- **Turned down on the way:** "the first secret wins while there is none". A review found the hole: the builder template starts the server on every instance, also one used with `fileApi: 'off'` or whose setup failed, and `runner` could claim that server and act as the default user. Also turned down: re-keying by signing with the old secret, which the claim makes unnecessary.
- **Why:** code running as a second user (`runner`, for untrusted app code) can reach `localhost:3737`. It mustn't be able to act as the default user, or the user separation is gone. That separation is hardening on top of Agent37's model, in which the instance is the boundary (above).
- **Why signing rather than sending the secret on each request:** if the server restarts, such code could take the port for a moment and capture a plain secret from the next request. A captured signature isn't single-use, but it can only repeat that same request, with the same body, while the signature is still accepted (above).
- **Turned down for now:** one-use signatures (a nonce cache) and a signed proof on every answer, so the client knows the server is ours. A fake server could only mislead the backend about files the app's own code can change anyway.
- **On a plain base image** app code runs as the default user and can read the secret file. There the file API gives it nothing it doesn't already have.

### Phase 1 scope (2026-12-24)

- **Routes:**
  - `GET /v1/files/kit`: identify the server.
  - `PUT /v1/files/secret`: set the secret, with a matching claim or when it is already the stored one (above).
  - `GET /v1/files/content`: read a file.
  - `PUT /v1/files/content`: write a file to a temp file beside the target, check its length and sha256, keep the mode, follow a symlink, then rename.
  - `GET /v1/files/archive`: a whole folder as `.tar.gz`. A failed archive breaks the connection, so it can never look complete.
- **Protected:** the server refuses `~/.agent37-kit` (its secret and state) and `~/.agent37` (boot hooks) after resolving symlinks, and leaves them out of archives. A path is resolved down to its deepest existing folder, so a symlink above a folder that doesn't exist yet can't carry a write outside the root. The exec path doesn't have these checks; it writes wherever the default user may.
- **Measured (2026-12-24):**
  - Agent37's edge holds an upload until the client has sent all of it, so a client that drops out never reaches the server; the staging protects against what's left ([files without a file API](guides/files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server)).
  - On `agent37-base` with `install`: a 20 MB round trip in one request each way, the mode and symlinks kept, a cut upload left the old file and no temp file (thanks to the edge, see above; the unit tests cut the body at the server itself), unsigned, wrongly signed and protected requests were refused, a folder download held the project without the kit's state, a sleeping instance woke for a read (6.6 s), and the server came back after a restart.
  - On a cloud-built `templates/builder` with `baked`: the server was up from boot and took its secret, and `runner` could neither read the secret, call the server unsigned, nor replace the secret.
- **Client:** `writeFile` and `readFile` use HTTP once the server answered; `downloadFolder` is new. One signed probe per instance object decides, shared by the calls that need it at once. On a 401, a 502, "not ready" or a read cut off midway, that one operation uses exec and the probe runs again a minute later. A path outside the server's root (`/home/node` in `templates/builder`) also goes through exec, and the server stays in use.
- **Edits stay on exec:** an edit is one small request already.

### Limits live in the tools, not the prompt (2026-12-24)

- **Decided:** the model never needs to know Agent37's limits. A tool that would hit one handles it. The example `shell` tool runs every command from a file (so a long command has no size limit) with its output going to files on the instance. Short output comes back whole. For long output the model gets its start and end, plus the file's path and size, so it can read the rest with `sed -n` or `rg`. When something does fail, the error says the next step in one sentence. Tool descriptions say what the tool is for, not its limits.
- **Why:** every word in a prompt costs on every turn, and a model forgets a rule it rarely needs. An error at the moment it matters is read.

## Defaults you can change

Chosen as defaults; change them freely:

- signed requests without a nonce or proof (above);
- the file API off by default, baked into our own template;
- the base image first, then the app-stack image;
- deploys to Cloudflare from the backend, not from the instance.

## Later, and what would trigger it

| Feature | Trigger |
| --- | --- |
| A kit base image: the file server baked in, a `runner` user, the process scripts, Node and pnpm under `/usr/local`, no web terminal | Next, after the file API |
| An app-stack image on top: Vite, React, Hono, and SQLite as Cloudflare D1, run in `workerd` through Cloudflare's Vite plugin, with a warm pnpm store | After the base image. First check whether a cloud build can start `FROM` another workspace template; if not, publish the base to a registry |
| Deploying to Cloudflare from the backend: download the build with the file API's archive route, then deploy with the token kept on the backend | With the app-stack image. A token inside the instance would be readable by the model's code |
| Resumable uploads (chunks, then publish) for big files | Uploads over about 32 MiB that fail near the end |
| Range reads, `stat`, listing, move, delete and `mkdir` over HTTP | When listing or reading parts of files shows up in a measured slow path |
| Version tags (ETag) and "write only if unchanged" | Two writers on one file: a second backend process, or a user editing next to the agent |
| An edit route in the file server | When edits dominate latency; it saves about 0.35 s per edit |
| Upload a `.tar.gz` and extract it | Importing projects, only with tar safety rules (no absolute paths, no `..`, no links out) |
| One-use signatures and a signed proof on answers | If the app's code ever handles data it can't already change |
| A file-change stream | Changes from outside the agent's tools must appear live (see above) |
| The Mastra filesystem on the file API | When the Mastra adapter is used with big files |
| Shared file API state across server processes (like `urlStore`) | A platform that builds an instance object per request |
| The same path rules (protected folders, a root) on the exec path | If untrusted code runs as the default user's neighbour and the backend writes paths the model chose through exec |
| Path checks that hold against a racing symlink (check the opened file, write through the opened folder) | If `runner` can write in a folder the backend reads or writes through the file server; the exec path has the same gap (row above) |

## Asks for Agent37

Requests that would remove code here, in [platform patterns](guides/platform-patterns.md#things-agent37-could-add).
