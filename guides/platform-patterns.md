# Patterns for a builder platform

**In short.** The other guides cover how each piece works; this one is about running many projects for many users. Keep the project-to-instance mapping in your own database, and start new projects by forking a prepared instance. Let Agent37's idle timer put projects to sleep, and call only what the current situation needs. Allow one chat turn at a time per project, keep checkpoints for undo, and limit what each instance can spend.

## Keep the project-to-instance mapping yourself

Save the instance ID on your project row when you create it. Reconnect with `new Agent37Instance({ id: row.instanceId })` or `new Agent37Sandbox({ instanceId })`.

Don't use the create call's `Idempotency-Key` as the mapping. (The key marks a repeated request as the same one.) Agent37 keeps it for 24 hours, and the same key with any different option (a new template, a new name) is refused with `409 idempotency_key_reused`. The key's job is only to make one create call safe to retry.

## Start new projects from a fork

`instance.fork()` (`POST /v1/instances/{id}/fork`, [docs](https://www.agent37.com/docs/agents-api/instances/fork.md)) copies an instance, disk included, into a new one with its own ID, URLs and budget. The source can be asleep, and isn't woken. A fork takes about 2 seconds, so forking a prepared instance saves the dependency install on every new project.

The pattern is to keep one "golden" instance per stack: for example, a Vite + React starter with dependencies installed, asleep most of the time. Fork it for each new project, and refresh it now and then.

Two cautions:

- A fork copies the source's environment, metadata, auto-delete and sleep settings. Never put one customer's secrets in a golden instance's `env`.
- A fork is a copy at a moment, not a link. Updating the golden instance doesn't change existing projects.

For a versioned, pinned starting point, use `instance.snapshot(name)` (`POST /v1/instances/{id}/snapshot`, [docs](https://www.agent37.com/docs/agents-api/instances/snapshot.md)). It turns an instance's disk into a template revision. That loop is slower than a fork. To build images from a Dockerfile instead, see [custom templates](custom-templates.md).

## Let projects sleep on Agent37's timer

A sleeping instance pays only for its disk and doesn't count toward your awake-memory limit. It wakes on the next exec or preview request in about 1.3-3.2 s (up to 7 s seen). The repo creates instances with auto-sleep after 300 s idle, Agent37's minimum.

Let that timer decide. It counts exactly what keeps a project in use: every exec, and bytes moving through any of the instance's URLs. So a preview open in a tab your app can't see keeps it awake, and nothing else does.

These don't count ([auto-sleep docs](https://www.agent37.com/docs/agents-api/instance-auto-sleep.md)):

- a silent open connection
- a running process
- `info()`
- the instance's own outbound requests

A job writing to disk doesn't count either. It freezes for the whole nap and resumes on wake.

Guessing earlier (`instance.sleep()` "when a turn ends and nobody seems to look") saves a few minutes of a small machine. When the guess is wrong, the next viewer waits for a wake. Call `sleep()` when you know: the user closed the project, signed out, or a nightly job tidies up.

Avoid stopping instances. A stopped instance doesn't wake on a preview request (`502 container_unreachable`), and its processes are gone.

## Which calls each situation needs

Your app knows which situation it is in, so it never needs to ask the instance first. Every exec is activity and wakes a sleeper. `info()` is neither.

| Situation | Call | Don't |
| --- | --- | --- |
| The agent runs a tool, instance awake or asleep | the exec itself | ask `info()` or `start()` first |
| A reply ended and it used tools | one `runTogether` for the panel | ask `info()` first |
| A reply ended without tools (chat only) | nothing | refresh the panel |
| The user opens the preview | `ensureProcess` once, then the cached link | call either on every render or tab switch |
| The user opens the files or status panel, no reply running | `info()`, then as below | refresh on a timer |
| Nobody is looking and no reply runs | nothing: the timer puts it to sleep | poll, or `sleep()` on a guess |
| The agent left a long job running in the background | see below | expect the job to keep the instance awake |

**A tool call.** The exec wakes a sleeping instance, and the kit starts a stopped one. A running exec keeps the instance awake.

**After a reply.** If it used tools, the instance is awake. If it was chat only, refreshing the panel would wake it for nothing.

**The preview.** Once open, its own traffic keeps the instance awake.

**The files or status panel.** If `info()` says asleep, show the last snapshot marked "asleep", with a Wake button. If it says awake, send one `runTogether`.

**A background job.** It freezes when the instance falls asleep and resumes on wake. If the turn waits for it, check on it with an exec now and then (each one is activity). If it should finish unattended, raise `idle_timeout_seconds` for that time.

## One turn at a time per project

Nothing in Agent37 or Mastra stops two chat turns from working on one project at once (two tabs, a retry, a second collaborator). Then two models edit the same files and restart the same servers.

Take a lease per project on your side (a lock that expires, such as a row lock or a Redis key with a timeout) for the length of a turn. Queue or refuse the second turn.

## Checkpoints and undo

Users expect to undo a turn. The options, cheapest first:

- A git commit per turn inside the instance (`git add -A && git commit -m "turn 12"`), and `git reset --hard` to go back. It is fast, and the history travels with forks.
- A fork per checkpoint, when you need the whole machine (installed packages, databases) back.
- A source of truth outside the instance (a git remote, object storage). It also survives a lost instance. You then have to bring back files the instance changed by itself, like lockfiles.

## Errors back to the model

A builder's model needs to see what broke. There are two common sources:

- The dev server's log: `instance.processLogs(name)`, read by your server after each turn.
- The browser: inject a small script into the previewed page that posts `window.onerror` and failed requests to the parent frame, and pass those to the next turn.

`processLogs` is for named processes. Servers a model started with `&` can be found with `instance.listServers()`, which also says where each one's output goes ([processes, boot hooks and sleep](processes-hooks-and-sleep.md)).

## Cost controls

- Leave each instance's managed-services budget at $0 unless the app being built needs Agent37's LLM itself ([untrusted code](untrusted-code.md)).
- Read per-instance managed spend for one month with `instance.usage('YYYY-MM')` (`GET /v1/instances/{id}/usage`).
- Receive status changes as webhooks ([docs](https://www.agent37.com/docs/agents-api/webhooks.md)), for example to notice an instance that never sleeps.
- Set `auto_delete_seconds` for projects abandoned after a trial.

## Things Agent37 could add

These requests would remove code from this repo, listed in the order they'd help a builder:

1. Streaming exec output, so a long `npm install` can show progress.
2. `cwd`, `env`, `timeout` and `stdin` on exec, which would replace the supervisor script.
3. A create option that injects no platform tokens.
4. The file API on `agent37-base` and custom templates. It was asked in December 2026. Agent37's answer is to build from an agent `-base` image instead (see [what to build FROM](custom-templates.md#what-to-build-from)); the kit runs its own small server.
5. Revocable preview links.
6. An option to run the base image without its browser terminal.

## Measured

The timings here were measured from a server far from Agent37's hosts, so compare them with each other rather than taking them as absolutes.

- **Fork:** a running copy in 1.9-2.1 s, with a 49 MB `node_modules` intact and working. The source can be asleep.
- **`npm install`** of Vite, React and Tailwind: 10.3 s in the same tests.
- **Wake:** about 1.3-3.2 s, up to 7 s seen.
- **A job writing to disk:** an instance with `idle_timeout_seconds: 300` fell asleep 439 s after the last exec while a loop was still writing every second. The loop froze for the whole nap and resumed on wake.
- **Stopped instance (2026-12-25):** a preview request got `502 container_unreachable`.
- **A long exec:** one 420 s command on an instance with a 300 s idle timer finished with the instance `running` at every check.
