# Processes, boot hooks and sleep

A coding agent starts things that never finish: `npm run dev`, a watcher, a long build. Exec waits for a command to end, so these need their own handling, and they meet two platform facts: instances sleep, and instances restart.

## What sleep and restart do to a process

| Event | Processes | Files |
| --- | --- | --- |
| Auto-sleep or `sleep()`, then wake | Frozen and resumed. A server is still up after wake, and the same process serves it (measured with Vite). | Kept |
| Stop, then start | Gone. `/tmp` is wiped too. | Kept |
| Template update (`POST /instances/{id}/update`) | Gone | Kept under `/home/node`; the OS layer is replaced |

Boot hooks run on boot only, not on a wake: a wake resumes the processes as they were, so there's nothing to restart.

Sleep is what makes an idle project cheap: a sleeping instance pays only for its disk. Agent37's idle timer is usually the right judge of when (see "Let projects sleep on Agent37's timer" in [platform patterns](platform-patterns.md)); `instance.sleep()` (`POST /v1/instances/{id}/sleep`, 1.5 s measured) is for when you know nobody needs it, such as a closed project.

Auto-sleep counts only traffic: exec requests and requests to a URL of the instance. A background job writing to disk is not activity. We measured an instance with `idle_timeout_seconds: 300` fall asleep 439 s after the last exec while a loop was still writing every second; the loop froze for the whole nap and resumed on wake. So a ten-minute build started in the background is paused halfway unless something keeps the instance busy. Either poll it (each exec counts as activity) or create the instance with a longer `idle_timeout_seconds` for that work.

## Starting a process: one request that knows whether it worked

Agent37's exec has `background: true`, which returns a process ID, but it throws the output away and can't tell you whether a server came up. `instance.startProcess(name, command, { cwd, port })` does it in one request:

1. Save the command as `~/.agent37-kit/processes/<name>.sh` (the folder is the `stateDir` option).
2. Start it with `setsid nohup`, so it outlives the request and gets its own process group (and later stops with all its children). Output goes to `<name>.log`. The process ID and its start time go to `<name>.pid`.
3. With a port: wait up to a minute until the port answers on the instance's own address, then return the log's last lines. If the process died, fail with its last 30 log lines. If it answers only on localhost, fail with "start it with host 0.0.0.0": visitors arrive on the instance's address, not on localhost. Without a port: look once after a second and say whether it is still running.

"Is it still running?" compares the process's start time, not just its number: after a restart the number may belong to another program. The command line isn't a good check either, because a command that uses `exec` replaces itself.

`processStatus(name)`, `processLogs(name, lines)` and `stopProcess(name)` work on the same files. `ensureProcess(name)` starts a known process again if it isn't running (and waits for its port), and fails for a name nothing was started under, which also makes it a check that a port belongs to you before you link it.

## Boot hooks: processes come back after a restart

Agent37's base and agent images run two scripts from the default user's home on boot (the entrypoint is public in `agent37-platform/templates`):

- `~/.agent37/hooks/post-restart.sh` on every boot, with a 5-minute limit.
- `~/.agent37/hooks/post-image-update.sh` on the first boot of a new image, with a 15-minute limit, run again on the next boot until it succeeds.

`startProcess(..., { restartOnBoot: true })` marks the process and adds one marked line to `post-restart.sh` (keeping anything else in it) that runs `~/.agent37-kit/restart.sh`. That script starts every marked process that isn't running, without waiting for them: the hook has five minutes, and a dev server can take one to answer. Processes started without the flag never run again on their own, so a one-off job can't run twice. `stopProcess` removes the mark.

The live test stops the instance, lets the next exec start it, and checks that the port answers with a new process and that an unmarked job didn't run again.

Two limits:

- Hooks run as the image's default user. A process started with `user: 'root'` is saved under root's home, which the hook never reads.
- A template that replaces the base image's entrypoint runs no hooks unless its own entrypoint does (`templates/builder` does; see custom-templates.md).

## Why not Mastra's process manager

Mastra's sandbox contract has an optional process manager (`sandbox.processes`), which gives the built-in command tool `background: true` and process tools. `Agent37Sandbox` doesn't implement it yet. It would sit on these same scripts, but Mastra expects to read a process's output as it arrives, and on Agent37 that means polling with exec, and every exec counts as activity that keeps the instance awake. Until that trade-off is settled, use `sandbox.instance.startProcess` from a tool of your own (examples/workspace-plus-tools.ts).
