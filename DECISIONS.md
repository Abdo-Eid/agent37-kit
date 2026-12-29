# Decisions and what's next

This file says why the kit is the way it is, and what we chose not to build yet. Each entry says what was decided, why, what was turned down, and what would make us change it. Dates are when the decision was made, and the guides hold the measurements, which this file links.

- [Documented is not required](#documented-is-not-required): take only what your product needs.
- [How the kit is shaped](#how-the-kit-is-shaped), [Commands and files](#commands-and-files), [Processes](#processes), [Showing an instance](#showing-an-instance), [Agent37's security model](#agent37s-security-model) and [The file API](#the-file-api): the decisions.
- [Defaults you can change](#defaults-you-can-change): choices that are free to change.
- [Later, and what would trigger it](#later-and-what-would-trigger-it): what isn't built yet.
- [Asks for Agent37](#asks-for-agent37): requests to the platform.

## Documented is not required

The guides show what can be done and the cheapest way to do it: usage meters, a status panel, preview links, a file server, boot restarts. That doesn't mean an app should do all of it.

Different platforms need different things, and several of these were built only to prove they work. Take what your product needs and leave the rest out. Each piece works without the others, and the base stays small so that leaving things out costs nothing.

## How the kit is shaped

### Reference code, not a package (2026-12-24)

- **Decided:** there is nothing to install. People copy files into their own project and change them to fit.
- **Which files:** the README's ["Take only what you need"](README.md#take-only-what-you-need) table. The scripts on their own (`scripts.ts`) are a row there.
- **The base:** 8 files under `src/`: `errors.ts`, `instance.ts`, `client/api.ts`, `client/files.ts`, `client/edit-script.ts`, `client/shell.ts`, `client/background.ts` and `client/servers.ts`. It is checked by typechecking exactly those in an empty folder.
- **Why:** every platform has its own rules (folder layout, tool names, which ports to show). A package would either force ours or grow options for everyone's.
- **Turned down:** an npm package with peer dependencies.
- **Would change if:** several projects copy the same code unchanged and keep asking for updates.

### A neutral base, examples on top (2026-12-24)

- **Decided:** `Agent37Instance` and `Agent37Api` know nothing about agent frameworks or tool names.
- **Optional layers:** the Mastra adapter (`src/mastra/`) and the example tool set (`examples/tools/`).
- **Why:** the first version took its names (`start_server`, `open_preview`) from a prototype. A base others build on must not carry one product's opinions.
- **Turned down:** shipping the example tools as the API.

### Only the latest Mastra (2026-12-24)

- **Decided:** the adapter targets the current `@mastra/core` only.
- **Why:** reference code is read and copied, so supporting old versions only adds branches nobody copies.

### License split (2026-12-24)

- **Decided:** everything except `src/mastra/` and `test/` is MIT No Attribution, so a copy needs no notice.
- **The exception:** `src/mastra/` and `test/` still contain code from Agent37's `mastra-agent37` example. They stay MIT with Agent37's notice, in their own `LICENSE` files.
- **Why:** the base's request code was rewritten so that none of the example's code is left in it. That lets a project copy the base without a license file.
- **Rule:** don't copy code from Agent37's repositories into the base, including their gateway's file routes. Read them for behaviour, write from the documented contract, and run a line-overlap check against the source afterwards.

## Commands and files

### Files through exec, written whole (2026-12-23)

- **Decided:** by default every file operation is a shell command sent through exec. So it works on every image with the tools it needs. The file API below is the exception.
- **Writes:** a write goes to a hidden `.agent37-<uuid>` file beside the target and is renamed over it. It keeps the old file's mode and follows a symlink to its target.
- **Edits:** an edit sends only the changes and applies them in the instance.
- **Why:** a rename is instant, so a dev server never reads half a file and a failed upload never damages the old one ([files without a file API](guides/files-without-a-file-api.md)).
- **Cost:** base64 and the exec limits. Writes go in 448 KiB pieces and reads in 360 KiB pieces. One edit carries at most about 700 KB of changes.
- **Way out:** the file API below removes most of that cost where it's set up.

### Exec retries (2026-12-23)

- **Decided:** a dropped connection or a `504` is resent under the same exec `name`. Agent37 then returns the first run's result instead of running the command twice.
- **Refusals:** `try_again` and a failed wake are retried for about a minute. A stopped instance is started first ([limits and retries](guides/limits-and-retries.md)).

### A command with a timeout goes through a file (2026-12-24)

- **Decided:** with `timeoutSeconds`, `exec` writes the command to a temp file with the shell's built-in `printf`, then runs `timeout … sh <file>`.
- **Why:** passed as one argument (`timeout sh -c '<command>'`), a command over 128 KB failed, because Linux limits a single argument to that size. A built-in has no such limit.

### Commands travel as base64 in the example shell tool (2026-12-25)

- **Decided:** the example `shell` tool sends the model's command as base64 (the bytes written as plain letters and digits).
- **Why:** `pkill -f name` matched the shell tool's own command line, which held the command text, and killed it (exit 143). With base64 the words never appear in a command line.
- **Not a secrecy measure:** base64 hides nothing.

### Read calls accept a cancel signal (2026-12-24)

- **Decided:** `info`, `metrics`, `budget`, `usage`, `list`, `templates` and the other reads take an optional `AbortSignal`, so a caller can bound a wait.

## Processes

### "Is it running" from `/proc` (2026-12-23)

- **Decided:** a process counts as alive when its process ID still has the start time we saved (`/proc/<pid>/stat`). No port probe is involved.
- **Why:** a process ID can be reused after a restart. The command line changes when a command `exec`s another program. The start time survives both, and reading it can't hang.
- **Turned down:** checking the port on every look. One hung server made a panel take 7 s ([showing an instance](guides/showing-an-instance.md)).

### Process jobs run in order per name, with error codes (2026-12-24)

- **Decided:** `startProcess`, `restartProcess`, `stopProcess` and `ensureProcess` for one name run one after another on an instance object. Ensures queued back to back share one run.
- **Error codes:** `NOT_FOUND` (nothing started under that name), `PORT_IN_USE` and `PROCESS_FAILED`.
- **Why:** an app that used the kit had to keep its own queue (an ensure arrived before a start had finished) and matched on error text.
- **Restart:** `restartProcess` restarts with the saved command, so a caller doesn't need to know the command.
- **Stopping:** it waits for the whole process group. In `cd app && npm run dev` the shell exits before the server lets go of the port.
- **Limits:** log tails are capped at 20 KB. The port wait ends after a minute even if a server accepts connections and never answers.

### Servers can be found, not only named (2026-12-25)

- **Decided:** `listServers()` asks the instance what is listening, alongside the named processes, which stay.
- **How:** `ss` gives the ports. `/proc` gives each one's command, folder, output and start time.
- **Why:** models start servers with `&`, the way they know. A tool with its own way of starting servers made them fight it. In one app-builder run, 4 of 8 failed steps came from a server started by hand and then started again through the tool.
- **Can't do:** bring servers back after a fresh boot by itself (compare `bootId` to notice one).
- **Can't do:** see variables set inline.
- **Can't do:** name a server whose starting command is still running (`inRunningCommand`).
- **Measured:** the process group's leader is gone by the time the command returns, so the useful process is the topmost one below init (the system's first process).
- **Measured:** npm reports its command as one string and can drop the `--` (`npm run`, `npm start`, `npx` as `npm exec`), which the parser puts back. `npm --prefix app` loses its `--prefix`, which can't be recovered.
- **Measured:** through a raw exec, `&` needs `> log 2>&1`, or the exec waits until the server ends. Sleep keeps `bootId`, pids and start times; a restart changes `bootId`.
- **Measured:** `ps` isn't installed; `ss` is.

## Showing an instance

### One exec per view (2026-12-24)

- **Decided:** a panel loads with one `runTogether` exec, which runs several scripts and returns each one's own result.
- **Refresh:** per change (a reply ended, Refresh pressed), never on a timer.
- **Why:** measured 7.2 s for a typical chain of requests against 0.9 s for one exec ([showing an instance](guides/showing-an-instance.md)). An exec on a timer keeps the instance awake and billed.

### If you show meters: `free` and `df`, not `metrics()` (2026-12-24)

- **Decided:** an app that wants live memory and disk meters adds two lines to the view's exec: `free -b` and `df`.
- **`metrics()`:** it is for history and charts. Most apps can skip meters entirely.
- **Why:** `free` and `df` report the container's own numbers in an exec the view already sends. `metrics()` is history, sampled about once a minute ([showing an instance](guides/showing-an-instance.md#usage-meters-if-you-want-them-two-more-lines-in-the-same-exec)).
- **Instance types:** `metrics()` exists on `vm` and `performance` instances too; only its memory series is empty there.
- **Resizing:** Agent37's resize docs say `metrics()` shows the instance's real working set (the memory in active use), the number to size against.
- **Corrects:** an earlier recommendation to use `metrics()` for the meters.

### Agent37's sleep timer decides (2026-12-24)

- **Decided:** let auto-sleep (300 s idle) put instances to sleep.
- **Call `sleep()` only** when you know nobody needs the instance: a closed project, or a nightly tidy-up.
- **Why:** the timer counts what keeps a project in use, including a preview in a tab the app can't see. A wrong guess makes the next viewer wait for a wake ([what counts as activity](guides/platform-patterns.md#let-projects-sleep-on-agent37s-timer)).
- **Turned down:** `sleep()` after every reply when "nobody seems to look".
- **Turned down:** tracking the time of the last command (`lastCommandAt`) to skip a state check. It saves 0.25 s and is only right while one server process talks to the instance.
- **See:** "Which calls each situation needs" in [platform patterns](guides/platform-patterns.md): the agent working, a turn starting on a sleeping instance, the user previewing, someone just looking.

### No file-watch stream (2026-12-24)

- **Decided:** no stream from the instance that reports file changes.
- **Why:** almost every change comes from the agent's own tools, and the app already knows when those run, so refresh then.
- **A watcher's cost:** it adds a connection and watch costs on `node_modules`, and keeps the instance awake while it sends.
- **Would change if:** changes made outside the agent's tools (a watcher, a generator, a second user) have to appear live. Then open it only while someone is looking.

### Blocked ports (2026-12-24)

- **Decided:** the client never makes a browser link for 3737, 7681, 22022 or 22023, whatever `allowPorts` says.
- **Why:** those ports are terminals or the instance's own API, and a signed link opens whatever runs on its port without the API key (confirmed by Agent37, 2026-12-25).
- **For apps:** allow only your own ports too, for the same reason ([preview links](guides/preview-links.md#link-only-your-apps-ports)).

## Agent37's security model

### The instance is the boundary (2026-12-25)

- **Decided:** the kit rests on Agent37's model, in which the instance is the security boundary.
- **Extra hardening:** the second Linux user (`runner`) and the file server's secret sit on top of it ([untrusted code](guides/untrusted-code.md#agent37s-model-the-instance-is-the-boundary)).
- **Why:** Agent37 doesn't treat users inside an instance as a boundary. But the hardening costs little and stops a confused or hostile app from rewriting the tools that run it.

## The file API

Exec is slow for big files. Measured: writing 5 MB took 30.8 s over exec and 15.5 s over direct HTTP, and reading it took 17.3 s against 5.7 s.

Agent37's own file API doesn't solve this. It exists only on agent images and has no lock of its own. It also writes in place, so readers can see partial sizes mid-write ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)).

Live probes on `agent37-base` showed three things about the edge (Agent37's front door to every instance):

- It routes `https://{id}.agent37.app` to whatever listens on port 3737. Agent37's urls page says the bare URL goes to the template's `default_port`, 3737 unless set, and that `agent37-base` has none; our probe on 2026-12-24 reached a server on 3737 there. It checks the API key and doesn't pass it in.
- It woke a sleeping instance for the request.
- A 100 MB upload and download each went in one request.

### Our own small server on 3737 (2026-12-24)

- **Decided:** a dependency-free Node program, written fresh from Agent37's documented `/v1/files` contract. It is the same on every image, and the kit holds it as text, like its edit script.
- **Setup:** `files: fileServer({ mode: 'baked' | 'install' })`. Leave `files` out to go without it, which is the default.
- **`baked`:** a template copies the program into `/usr/local/lib/agent37-kit/` and starts it from its entrypoint on every boot. It can't live under `/home/node`, because the instance's disk is mounted over it and would hide it.
- **`install`:** the kit writes it to `~/.agent37-kit/` and starts it as a process that restarts on boot.
- **Fallback:** exec, everywhere.
- **Turned down:** running Agent37's gateway ourselves. It needs a newer Node, brings an agent SDK and a chat API, and would bring back its license notice.
- **Turned down:** building FROM an agent `-base` image such as `hermes-base`, Agent37's supported way to get their file API on your own template (2026-12-25). It is much larger, has services with no login, and its writes land in place (Agent37 calls gateway#46 valid, low priority) ([what to build FROM](guides/custom-templates.md#what-to-build-from)).
- **Turned down as the default path:** scp/sftp over SSH, which Agent37 supports on every instance (keys through `POST /v1/ssh-keys`). It needs SSH key management per backend and an SSH client in the backend, and gives no signed single-request semantics or folder archive over plain HTTPS. It stays the native choice for very large one-off transfers.
- **Would change if:** Agent37 makes a file API part of its core offering on `agent37-base` and custom templates.

### The file server is an add-on (2026-12-25)

- **Decided:** `Agent37Instance` takes a `files` factory (a function that gives one instance object a faster way than exec to move whole files). What it makes is a small `FileTransport` interface: read, write, archive, setup.
- **No import:** `instance.ts` imports nothing of the file server.
- **`fileServer()`:** it lives in `client/file-api.ts` and makes such a factory. It checks for a secret when called, so a missing secret still fails before a billed instance is made.
- **Why:** a project copying `instance.ts` had to carry the file server and its client (about 560 lines) even with it turned off. An app copying the kit did exactly that.
- **Turned down:** keeping it inside the class behind an option.

### Signed requests (2026-12-24)

The secret:

- **Decided:** each instance has a secret that the backend computes as `HMAC-SHA256(master, instanceId)`, so it never has to be stored.
- **Where:** the server keeps it in a file only the default user can read (`~/.agent37-kit/file-secret`, mode 600, in a mode-700 folder).

Each request:

- **Signature:** the backend signs each request with that secret: method, path and query, a timestamp and the body's sha256.
- **Age:** the server accepts a signature up to 5 minutes old, plus one second per 64 KiB of the upload's declared `Content-Length`, at most one hour in all.
- **Why the extra time:** the edge holds an upload until it has all of it. A 115 MB upload at the measured ~385 KB/s would otherwise arrive with an expired signature. For an upload this is safe because the body's sha256 is signed and the length is checked.
- **Header:** the signature travels in `Authorization`. Measured: the edge passes `Authorization` (and a `Kit-Auth` header) through untouched and strips every `X-Agent37-*` header, as its docs say.

How the secret gets in (2026-12-24, changed twice):

- **Decided:** in two halves, and the secret itself never through exec.
- **Why:** a second Linux user can read the text of any running exec in `/proc/*/cmdline` (measured), so an exec carrying the secret would show it to `runner` for that moment.
- **Half one:** one exec, as the default user, writes the secret's sha256 to `~/.agent37-kit/file-claim`. The hash may show in `/proc`; it doesn't reveal the secret. `runner` can't write in that mode-700 folder.
- **Half two:** the backend sends the secret over HTTPS (`PUT /v1/files/secret`). The server compares it with the claim first; on a match it stores the secret and only then removes the claim.
- **Wrong secret:** it leaves the claim in place, so another user can't use it up.
- **Retries:** sending the secret that is already stored answers 200, so a retry after a lost answer succeeds.
- **Same path for all:** a fork (which starts with its parent's secret), a snapshot and a new master each take one claim and one request.
- **Turned down on the way:** "the first secret wins while there is none". A review found the hole: the builder template starts the server on every instance, also one used without `files` or whose setup failed, and `runner` could claim that server and act as the default user.
- **Also turned down:** re-keying by signing with the old secret, which the claim makes unnecessary.

Why it is built this way:

- **Why sign at all:** code running as a second user (`runner`, for untrusted app code) can reach `localhost:3737`. It mustn't be able to act as the default user, or the user separation is gone. That separation is hardening on top of Agent37's model, in which the instance is the boundary (above).
- **Why not send the secret on each request:** if the server restarts, such code could take the port for a moment and capture a plain secret from the next request. A captured signature isn't single-use, but it can only repeat that same request, with the same body, while the signature is still accepted (above).
- **Turned down for now:** one-use signatures (a nonce cache) and a signed proof on every answer, so the client knows the server is ours. A fake server could only mislead the backend about files the app's own code can change anyway.
- **On a plain base image:** app code runs as the default user and can read the secret file. There the file API gives it nothing it doesn't already have.

### Phase 1 scope (2026-12-24)

Routes:

- `GET /v1/files/kit`: identify the server.
- `PUT /v1/files/secret`: set the secret, with a matching claim or when it is already the stored one (above).
- `GET /v1/files/content`: read a file.
- `PUT /v1/files/content`: write a file to a temp file beside the target, check its length and sha256, keep the mode, follow a symlink, then rename.
- `GET /v1/files/archive`: a whole folder as `.tar.gz`. A failed archive breaks the connection, so it can never look complete.

What is protected:

- **Refused:** `~/.agent37-kit` (the server's secret and state) and `~/.agent37` (boot hooks), after resolving symlinks. Archives leave them out.
- **Symlinks:** a path is resolved down to its deepest existing folder, so a symlink above a folder that doesn't exist yet can't carry a write outside the root.
- **Exec has none of this:** the exec path writes wherever the default user may.

Measured (2026-12-24):

- **Dropped uploads:** Agent37's edge holds an upload until the client has sent all of it, so a client that drops out never reaches the server. The staging protects against what's left ([files without a file API](guides/files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server)).
- **`agent37-base` with `install`:** a 20 MB round trip in one request each way, with the mode and symlinks kept.
- **Cut upload:** it left the old file and no temp file (thanks to the edge, see above; the unit tests cut the body at the server itself).
- **Refusals:** unsigned, wrongly signed and protected requests were refused.
- **Also:** a folder download held the project without the kit's state, a sleeping instance woke for a read (6.6 s), and the server came back after a restart.
- **A cloud-built `templates/builder` with `baked`:** the server was up from boot and took its secret. `runner` could neither read the secret, call the server unsigned, nor replace the secret.

The client (the `FileServer` class in `client/file-api.ts`):

- **Over HTTP:** `writeFile`, `readFile` and `downloadFolder`, once the server answered.
- **One probe:** one signed probe per instance object decides, shared by the calls that need it at once.
- **Fallback:** on the server's own 401, a 502, "not ready" or a dropped connection (including a read cut off midway), that one operation uses exec. The probe can run again a minute later.
- **Outside the root:** a path outside the server's root (`/home/node` in `templates/builder`) also goes through exec, and the server stays in use.

- **Edits stay on exec:** an edit is one small request already.

### Limits live in the tools, not the prompt (2026-12-24)

- **Decided:** the model never needs to know Agent37's limits. A tool that would hit one handles it.
- **The example `shell` tool:** it runs every command from a file (so a long command has no size limit), as a job with its output going to files on the instance (below).
- **Output:** short output comes back whole. For long output the model gets its start and end, plus the file's path and size, so it can read the rest with `sed -n` or `rg`.
- **Errors:** when something does fail, the error says the next step in one sentence.
- **Descriptions:** they say what the tool is for, not its limits.
- **Why:** every word in a prompt costs on every turn, and a model forgets a rule it rarely needs. An error at the moment it matters is read.

### Commands can move to the background (2026-12-25)

- **Decided:** `client/jobs.ts` runs every command detached, with its output in files and its exit code saved when it ends; the exec only waits for it. The example `shell` tool uses it.
- **Foreground:** the tool waits up to 60 s. Still running then, the answer comes back anyway, with the job's id, its log files and how to stop it, and the command keeps going.
- **Servers:** an open port doesn't end the wait (changed 2026-12-27, below).
- **Left running:** a command can end while a server it started with `&` goes on. The report says so (`leftRunning`) with its ports, and the job's files stay while it runs, because it still writes its output there.
- **Background:** `background: true` answers right after the start. Only the agent decides this: there is no button for the user.
- **Afterwards:** each later command's exec also asks about the jobs still in the background, so one that ended is reported with the next answer ("finished with exit code 0"), at no extra round trip.
- **Why:** the same two patterns coding agents already use: a command the agent sends to the background with a log file, and a long foreground command that turns into a background one instead of stalling. Before this, a forgotten `&` held the turn for 10 minutes and then the server was killed, and a remembered `&` lost its log unless the model redirected it.
- **Replaces:** the tool's 10-minute `timeout` kill.
- **Turned down:** a user button to move a running command to the background.

### An open port doesn't end a command's wait (2026-12-27)

- **Decided:** jobs no longer hand back when a port opens; `returnOnPort` is gone. A command goes to the background only when the agent asks (`background: true`) or after the 60 s wait.
- **Why:** an app builder's agent often starts a server and tests it in one command, `npm run dev & sleep 3; curl …`. Handing back when the port opened cut off the curl: in one app-builder build this happened in 4 of 4 such commands. Each time the agent ran its tests again, and a test that adds data could then run twice.
- **Your own code that starts a server** (a "start again" button) uses `startServerScript` with `port`: it waits until the server's own processes listen there, or exits with the end of its log (`START_SERVER_EXIT`). That was the hand-off's only other use, and it belongs with the server finder whose `command` and `cwd` it starts again.
- **The price:** a plain `npm run dev` without `background: true` now waits the full minute before it moves to the background (with the hand-off it came back in 1.9 s, measured). The answer then tells the agent to use `background: true` next time.
- **Turned down:** keeping the hand-off as an option that is off by default. One unused switch was enough to bring the cut-off back to a model's tool. Also turned down: keeping it on and guessing whether the command still has work after the server, which puts a guess on top of the shortcut instead of removing it.

### The example edit tool makes one change per call (2026-12-29)

- **Decided:** the example `edit_file` takes `path`, `old_text` and `new_text`. For several changes the model sends several calls at once; changes to one file wait in line and are made in the order sent.
- **Why:** a small model often breaks the JSON of a list of objects that hold code. In an app builder running Claude Haiku 5.5, 5 of 13 real calls with a list arrived broken. Replaying two moments from those chats gave 12 broken of 12 calls with the list (from 2 replies) and 0 of 22 with one change per call (from 5 replies). A small test, but all in one direction.
- **The price:** several changes to one file are no longer all or nothing. If one fails, the others are saved and the model gets an error for that one.
- **Commands wait for earlier changes:** `shell` and `start_server` first wait for the file changes sent before them, failed ones included. Tools sent together run at the same time, so a check like `npx tsc` could read the files from before the edits and pass on old code. On a real sandbox without the wait, a command sent with one edit missed it 3 of 6 times, and with three edits 6 of 6 times.
- **`instance.editFile` keeps its list:** code that calls it doesn't write JSON by hand, and gains from all or nothing in one request.

### `writeFile` says whether the file is new (2026-12-27)

- **Decided:** `writeFile` answers `'created'` or `'replaced'`, over exec (checked just before the move) and over the file server (201 or 200).
- **Why:** it creates missing folders without a word, so a mistyped folder looked like success. "created" where the model meant to change a file shows it the path was wrong. OpenCode's write tool does the same.

## Defaults you can change

Chosen as defaults; change them freely:

- the example shell tool's 60 s wait before a command moves to the background (above);
- signed requests without a nonce or proof (above);
- the file server not added by default, baked into our own template;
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
| Scripts baked into the image (one short command per call instead of the script's text) | Only if payload starts to matter: today each call sends 1-5 KB of script, and a round trip costs 0.25-0.9 s whatever its size |

## Asks for Agent37

Requests that would remove code here, in [platform patterns](guides/platform-patterns.md#things-agent37-could-add).
