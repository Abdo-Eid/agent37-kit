# Limits and retries

**In short.** Exec, Agent37's call for running a command on an instance, has a 1 MB request cap, a 512 KB cap on each output stream and a 900 s wait. A request that was refused never ran, so it is safe to repeat. A request whose answer was lost may still be running, so it is resent under the same name and doesn't run twice. Every exec is one round trip, and that is the main cost: batch your work.

## Three addresses, one key

This repo talks to Agent37 at three addresses with one API key:

| Address | What it does | Header |
| --- | --- | --- |
| `https://api.agent37.com/v1` | Creates, starts, stops and deletes instances, and makes preview links | `Authorization: Bearer <key>` |
| `https://sandbox.agent37.app/v1/instances/{id}/exec` | Runs a command | `X-Agent37-Key: <key>` |
| `https://{id}-{port}.agent37.app` | The instance's own address, which the file API uses (port 3737) | `X-Agent37-Key: <key>` |

## The numbers that shape the code

| Limit | Value | What it means for you |
| --- | --- | --- |
| Exec request body | 1 MB | A command and everything in it (file content, edits) must fit. Larger files go in pieces. |
| Exec stdout / stderr | 512 KB each, then `truncated: true` | Never trust cut output as data. Large reads go in chunks. A shell tool for a model can show cut output with a note. |
| One process argument on Linux | 128 KiB (`MAX_ARG_STRLEN`) | Matters only if you wrap a command (below). |
| Exec wait | up to 900 s, then 504 | A 504 does not mean the command stopped. |
| `idle_timeout_seconds` | 300 to 259200 | 300 s is the cheapest setting that still sleeps. |

Commands run with `sh -c` (dash on the base image) as the image's default user (`node` on Agent37's images), or as root with `"user": "root"`.

## The 128 KiB argument limit

Linux caps the length of one argument passed to a program. Agent37 runs your command as `sh -c` with the text split across several arguments, so a plain exec doesn't hit the cap. The text is still in the process's arguments, [readable by other users](untrusted-code.md#code-you-dont-trust-at-all).

If *you* wrap the command, for example as `python3 -c "<command>"`, you hit the limit. Pass large input on stdin.

## Refused: it never ran, so repeat it

Two situations look alike: a request that was refused, and one whose answer was lost.

A request is refused before running with:

- `409` or `503` with code `try_again`: the instance is waking, falling asleep or moving host, or already runs 48 commands (the per-instance limit).
- `503` with `wake_failed` or `wake_timeout`.

The command never started, so the client repeats it. It waits about a minute in all (`RETRY_WAITS_MS`: 0.5, 1, 2, 4, 8, 15, 15, 15 s).

A stopped instance (not a sleeping one) refuses exec with `400 invalid_request` before running anything. `Agent37Instance` then starts it and sends the command again. `Agent37Sandbox.start()` does the same on reconnect.

## Answer lost: it may be running, so resend it by name

A dropped connection, or a `504` after 15 minutes, leaves the command running or finished. Sending it again blindly would run it twice. `npm install` twice is fine; `INSERT` twice is not.

For this case, exec has a `name`. In Agent37's words: "send the identical request again with the same `name`: you get that run's result, waiting for it if it is still running, and the command does not run a second time" ([exec docs](https://www.agent37.com/docs/agents-api/exec.md)). Agent37 remembers a name while its command runs and for 5 minutes after.

The client gives every exec its own name. After a dropped connection or a 504, it resends the identical request up to three times. Only then does it fail with "the command may still be running".

## Long requests

Node's `fetch` stops waiting for response headers after five minutes, but an exec can take fifteen. The client uses `https.request` with TCP keep-alive and its own 915 s deadline instead.

## Keep the key out of errors

The client builds error messages from the HTTP status and the error code only. It never uses the response body, the request headers or the command: a command can carry file content, and a response can echo it.

## Round trips are the cost

Every exec is one HTTPS round trip, and that dominates.

Batch work into one command where you can:

```ts
await box.exec('cd app && npm install && npm run build');   // one round trip, not three
```

Write many files at once. `Agent37Instance.writeFiles` and `Agent37Sandbox.writeFiles` write six at a time.

The supervisor behind `Agent37Sandbox.executeCommand` (a small program that runs your command and watches it) adds about 200 ms per command. It buys a per-command timeout, cancellation and exact exit codes. Agent37's exec has no `cwd`, `env`, `timeout` or `stdin` fields (they're ignored), so without the supervisor you'd build those into the command yourself.

## Parallel tool calls

Mastra runs the tool calls of one model step at the same time. An agent that writes a file and runs it in the same step can run the old file.

The example tools in `examples/tools` put changes to one file in line, in the order the model asked for them. They can't order an edit against a command. If that matters, say in the instructions: "run a file only after the step that changed it".

## Measured

- **`try_again` after a host change:** it lasted close to a minute.
- **Resend by name:** a `sleep 12` whose connection was cut at 2.5 s, resent under its name, returned its result and ran once.
- **Round trips from a server far from Agent37 (p50):** a raw exec of `true` 675 ms, `executeCommand` through the supervisor 881 ms, a 2 KB `writeFile` 652 ms, an `editFile` 790 ms. From a server near Agent37's hosts the absolute numbers are smaller, but the shape holds.
- **20 small files:** 12.9 s written one after another, 1.5 s six at a time.
- **Parallel write and run:** an agent ran the old file in `examples/mastra-workspace.ts`.
