# Processes, boot hooks and sleep

**In short.** A coding agent starts things that never finish: `npm run dev`, a watcher, a long build. Exec waits for a command to end, so these need their own handling. The kit offers two ways: start them like in a terminal (`&`) and find them later by their port, or start them as *named processes* that the kit remembers and brings back after a reboot. *Jobs* make sure no command stalls the caller: one that keeps running moves to the background with its log in a file. Sleep keeps running programs; a fresh boot doesn't.

## Two ways to run a server

**Plain `&`.** Start the server the way a model already knows, and ask the instance later what's listening:

```ts
await box.exec('cd app && npm run dev > dev.log 2>&1 &');
const { bootId, servers } = await box.listServers();
// servers[0]: { port: 5173, command: ['npm run dev'], cwd: '/home/node/site/app',
//               output: '/home/node/site/app/dev.log', startedAt: 1798211001.7, reachable: true }
```

`listServers()` asks Linux (`ss` for the listening ports, `/proc` for each process), so it finds a server however it was started. Nothing is saved anywhere.

**Named.** The kit saves the command under a name, waits until the port answers, and can start it again after a reboot:

```ts
await box.startProcess('web', 'npm run dev', { cwd: 'app', port: 5173, restartOnBoot: true });
```

**Which to pick.**

- Pick **plain `&`** when a model starts the servers. It's what the model knows, there's no second way to learn, and nothing gets out of step when it starts or kills a server by hand.
- Pick **named** when your own code starts them and must know they came up, or when they must come back by themselves after a reboot.

## Commands that don't end: jobs

A model doesn't always know whether a command will finish. `npm install` ends; `npm run dev` doesn't; a build might take two minutes. `client/jobs.ts` runs any command so that it can't stall the caller, the way a coding agent's own terminal does:

- Every command starts detached, with its output in files and its exit code saved when it ends. The exec only waits for it.
- If it ends within the wait (60 s in the example tool), the answer is its output and exit code, as usual.
- If it's still running then, the answer comes back anyway and the command keeps going.
- `background: true` (`waitSeconds: 0`) answers right after the start.
- If the command ends but something it started with `&` goes on (`npm run dev & sleep 3; curl …`), the report says so (`leftRunning`), with the ports it listens on.

An open port doesn't end the wait. A model often starts a server and tests it in one command, and the answer has to carry the test's output. When your own code starts a server, such as a "start again" button, use `startServerScript` with a `port` instead (below).

What the model reads after running `cd app && npm run dev & sleep 3; curl -s localhost:5501/api/health` (the output, id and pid vary):

```text
{"ok":true}
The command ended, but something it started still runs in the background (it listens on port 5501).
Its output goes to ~/.cache/agent37-kit/jobs/2b7e5f9a-….out and its errors to ~/.cache/agent37-kit/jobs/2b7e5f9a-….err.
Stop it with: kill -- -70
```

Each job runs in a process group of its own, so `kill -- -<pid>` stops it and everything it started, also what it left running. A later command's exec can also ask about jobs still in the background (`alsoReport`), so one that ended is reported with the next answer at no extra round trip. Old job files are cleaned up: finished jobs older than a day, and all but the 20 newest. A job still running, or one that left something running, keeps its files: that program still writes its output there.

Jobs and the two ways above work together. A server started as a job is found by `listServers()` like any other, and its log is already in a file.

## What sleep and a fresh boot do

| Event | Running programs | Files |
| --- | --- | --- |
| Sleep, then wake | Frozen and resumed: the same process serves again | Kept |
| A wake that can't restore memory | Gone: the instance boots fresh | Kept |
| Stop, then start | Gone | Kept under `~/`; `/tmp` is wiped |
| Template update | Gone | Kept under `/home/node`; the rest is the new image |

Sleep is what makes an idle project cheap: a sleeping instance pays only for its disk. Agent37's idle timer is usually the right judge of when ([platform patterns](platform-patterns.md#let-projects-sleep-on-agent37s-timer)). Call `sleep()` yourself only when you know nobody needs the instance, such as a closed project.

The timer counts only traffic, so a ten-minute build left running in the background gets paused halfway. Poll it (each exec counts as activity), or give the instance a longer `idleTimeoutSeconds` for that work.

## Plain `&`: what to know

- **Send the output to a file: `> dev.log 2>&1 &`.** Through a raw `box.exec`, this is required: without it, the exec waits for the server's output to close, which means until the server ends. Through a job (above), the output is already in the job's files and kept while it runs.
- **A fresh boot ends them.** Nothing starts them again. Compare `bootId` with the one you saw before: a new one means the instance booted fresh. Then start them again yourself, or tell the user or the model. `startServerScript` takes the `command` and `cwd` a server reported; with its `port` it waits until the server listens there, or exits with the end of its log:

  ```ts
  const out = await box.exec(startServerScript({ command: server.command!, cwd: server.cwd!, log: '/home/node/.logs/web.log', port: 5173 }));
  // exit 0: listening, stdout is its pid. START_SERVER_EXIT.stopped or .notListening: stderr says why, with the log's end.
  ```
- **Listen on `0.0.0.0`.** A server on `127.0.0.1` (Vite's default without `--host`) comes back with `reachable: false`: a preview link can't show it.
- **Some details aren't recorded.** Variables set inline (`PORT=3001 npm run dev`) aren't in the command line. npm rewrites its own as one string and can drop the `--` before the script's flags (`npm start`, `npm run`, and `npx`, which shows as `npm exec`); the parser puts it back. What npm drops entirely can't come back: `npm --prefix app run dev` loses its `--prefix app`, so `cd app && npm run dev` is the form that can be started again.
- **Still running?** A server started by a command that hasn't returned yet (`npm run dev & sleep 8; curl …`) is listed with `inRunningCommand: true` and no command, until that command returns.
- **Stopping one** stops everything its command started: `stopServerScript(server.topPid)`. Two servers under one `concurrently` go together.

## Named processes: how `startProcess` works

Agent37's exec has `background: true`, which returns a process ID, but it throws the output away unless the command redirects it, and it can't tell whether a server came up. `startProcess(name, command, { cwd, port })` does it in one request:

1. Save the command as `~/.agent37-kit/processes/<name>.sh` (the folder is the `stateDir` option).
2. Start it with `setsid nohup`, so it outlives the request and gets its own process group, and later stops with all its children. Output goes to `<name>.log`; the process ID and its start time go to `<name>.pid`.
3. With a port: wait up to a minute until the port answers on the instance's own address, then return the log's last lines. If the process died, fail with its last 30 log lines. If it answers only on localhost, fail with "start it with host 0.0.0.0". Without a port: look once after a second and say whether it still runs.

"Is it still running?" compares the process's start time, not just its number: after a restart the number may belong to another program. The command line isn't a good check either, because a command that uses `exec` replaces itself.

`processStatus(name)`, `processLogs(name, lines)` and `stopProcess(name)` work on the same files. `ensureProcess(name)` starts a known process again if it isn't running and waits for its port; it fails for a name nothing was started under, which also makes it a check that a port is yours before you link it.

## Boot hooks: named processes come back

Agent37's base and agent images run two scripts from the default user's home on boot (the entrypoint is public in `agent37-platform/templates`):

- `~/.agent37/hooks/post-restart.sh` on every boot, with a 5-minute limit. That includes a wake that boots fresh.
- `~/.agent37/hooks/post-image-update.sh` on the first boot of a new image, with a 15-minute limit, run again on the next boot until it succeeds.

`restartOnBoot: true` marks the process and adds one marked line to `post-restart.sh` (keeping anything else in it). On boot, that line runs `~/.agent37-kit/restart.sh`, which starts every marked process that isn't running, without waiting for them: the hook has five minutes, and a dev server can take one to answer. Processes started without the flag never run again on their own, so a one-off job can't run twice. `stopProcess` removes the mark.

Two limits:

- Hooks run as the image's default user. A process started with `user: 'root'` is saved under root's home, which the hook never reads.
- A template that replaces the base image's entrypoint runs no hooks unless its own entrypoint does (`templates/builder` does; see [custom templates](custom-templates.md#the-builder-template-templatesbuilder)).

## Why not Mastra's process manager

Mastra's sandbox contract has an optional process manager (`sandbox.processes`), which gives its command tool `background: true` and process tools. `Agent37Sandbox` doesn't implement it yet. Mastra expects to read a process's output as it arrives, which on Agent37 means polling with exec, and every exec is activity that keeps the instance awake. Until that trade-off is settled, use `sandbox.instance` from a tool of your own ([`examples/workspace-plus-tools.ts`](../examples/workspace-plus-tools.ts)).

## Measured

- **Sleep keeps servers:** a Vite server was up after a wake, served by the same process.
- **`/tmp` (2026-12-25):** a 4 GB tmpfs, held in memory, so big files there use RAM. It was empty after stop and start, while `~/` kept its files. Agent37's lifecycle page says files anywhere survive; this measurement says `/tmp` doesn't.
- **`sleep()`:** about 1.5 s.
- **A wake that can't restore memory** boots fresh: Agent37's `status_reason` is `memory_not_restored`, programs are gone and `post-restart.sh` runs, as after a start.
- **Named processes after a stop (live test):** the next exec started the instance, the port answered with a new process, and an unmarked job didn't run again.
- **Plain `&` on `agent37-base` (2026-12-25):**
  - By the time the starting command returns, the process group's leader is gone. The useful process is the topmost one below init (pid 1): for `cd a && npm run dev &`, that's `npm run dev`, with the app's folder as its folder.
  - Servers that keep printing survive with their output unredirected; the output just goes to a file that may be deleted.
  - `ps` isn't installed; `ss` is.
  - npm's command line read `npm run dev --port 5203` for `npm run dev -- --port 5203` (and in another run kept the `--`), `npm start --port 5403` for `npm start -- --port 5403`, `npm exec srv --port 5405` for `npx srv --port 5405`, and `npm run dev -- --port 5404` for `npm --prefix app run dev -- --port 5404`. Started again from what `listServers` found, with the `--` put back, the server came back on the same port.
  - `box.exec('cd app && npm run dev > dev.log 2>&1 &')` returned in 0.5 s; the same without the redirect hadn't returned after 20 s.
  - Through sleep and wake, `bootId`, each server's pid and `startedAt` stayed the same. After `restart()`, `bootId` was new and the servers were gone.
- **Jobs on `agent37-base` (2026-12-25):** with the port hand-off jobs had then (removed 2026-12-27), `npm run dev` without `&` came back in 1.9 s, as soon as its port opened, with the server still answering. `echo start; sleep 6; echo end` with a 3 s wait came back as running with `start`, and was reported finished with exit code 0 and both lines afterwards. `kill -- -<pid>` stopped a job's server; the job then reported as gone. `pkill -f` in a job didn't kill the job itself.
