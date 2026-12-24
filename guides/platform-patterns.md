# Patterns for a builder platform

The other guides cover how each piece works. This one is about running many projects for many users: where state lives, how a new project starts fast, and what Agent37 offers that this repo's code doesn't use yet. The numbers were measured from a server far from Agent37's hosts, so compare them with each other rather than taking them as absolutes.

## Keep the project-to-instance mapping yourself

Save the instance ID on your project row when you create it, and reconnect with `new Agent37Instance({ id: row.instanceId })` or `new Agent37Sandbox({ instanceId })`. Don't use the create call's `Idempotency-Key` as the mapping: Agent37 keeps it for 24 hours, and the same key with any different option (a new template, a new name) is refused with `409 idempotency_key_reused`. The key's job is only to make one create call safe to retry.

## Start new projects from a fork

`instance.fork()` (`POST /v1/instances/{id}/fork`, [docs](https://www.agent37.com/docs/agents-api/instances/fork.md)) copies an instance, disk included, into a new one with its own ID, URLs and budget. Measured: a running copy in 1.9-2.1 s, with a 49 MB `node_modules` intact and working, and the source can be asleep (it isn't woken). An `npm install` of Vite, React and Tailwind took 10.3 s in the same tests, so a fork of a prepared instance saves that on every new project.

The pattern: keep one "golden" instance per stack (a Vite + React starter with dependencies installed, asleep most of the time), fork it for each new project, and refresh it now and then. Two cautions:

- A fork copies the source's environment, metadata, auto-delete and sleep settings. Never put one customer's secrets in a golden instance's `env`.
- A fork is a copy at a moment, not a link: updating the golden instance doesn't change existing projects.

For a versioned, pinned starting point, `POST /v1/instances/{id}/snapshot` ([docs](https://www.agent37.com/docs/agents-api/instances/snapshot.md)) turns an instance's disk into a template revision. That loop is slower than a fork, and see custom-templates.md for building images from a Dockerfile instead.

## Let projects sleep, and put them to sleep yourself

A sleeping instance pays only for its disk and doesn't count toward your awake-memory limit. It wakes on the next exec or preview request in about 1.3-3.2 s. The repo creates instances with auto-sleep after 300 s idle, Agent37's minimum. You can do better: call `instance.sleep()` when a chat turn ends and nobody has the preview open. Avoid stopping instances: a stopped instance doesn't wake on a preview request (`503 wake_failed`), and its processes are gone.

## One turn at a time per project

Nothing in Agent37 or Mastra stops two chat turns from working on one project at once (two tabs, a retry, a second collaborator). Then two models edit the same files and restart the same servers. Take a lease per project on your side (a row lock, a Redis key with a timeout) for the length of a turn, and queue or refuse the second turn.

## Checkpoints and undo

Users expect to undo a turn. Options, cheapest first:

- A git commit per turn inside the instance (`git add -A && git commit -m "turn 12"`), and `git reset --hard` to go back. Fast, and the history travels with forks.
- A fork per checkpoint, when you need the whole machine (installed packages, databases) back.
- A source of truth outside the instance (a git remote, object storage), which also survives a lost instance. You then have to bring back files the instance changed by itself, like lockfiles.

## Errors back to the model

A builder's model needs to see what broke. Two common sources:

- The dev server's log: `instance.processLogs(name)`, read by your server after each turn.
- The browser: inject a small script into the previewed page that posts `window.onerror` and failed requests to the parent frame, and pass those to the next turn.

## Cost controls

- Leave each instance's managed-services budget at $0 unless the app being built needs Agent37's LLM itself (guides/untrusted-code.md).
- Per-instance usage: `GET /v1/instances/{id}/usage`. Status changes as webhooks ([docs](https://www.agent37.com/docs/agents-api/webhooks.md)), for example to notice an instance that never sleeps.
- `auto_delete_seconds` for projects abandoned after a trial.

## Things Agent37 could add

Requests that would remove code from this repo, in the order they'd help a builder:

1. Streaming exec output, so a long `npm install` can show progress.
2. `cwd`, `env`, `timeout` and `stdin` on exec, which would replace the supervisor script.
3. A create option that injects no platform tokens.
4. The file API on `agent37-base` and custom templates.
5. Revocable preview links.
6. An option to run the base image without its browser terminal.
