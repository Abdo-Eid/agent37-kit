# Limits and retries

This repo talks to Agent37 at three addresses with one API key:

- `https://api.agent37.com/v1` creates, starts, stops and deletes instances and makes preview links. It takes `Authorization: Bearer <key>`.
- `https://sandbox.agent37.app/v1/instances/{id}/exec` runs a command. It takes `X-Agent37-Key: <key>`.
- `https://{id}-{port}.agent37.app` is the instance's own address, which the file API uses (port 3737). It takes `X-Agent37-Key: <key>`.

## The numbers that shape the code

| Limit | Value | What it means for you |
| --- | --- | --- |
| Exec request body | 1 MB | A command and everything in it (file content, edits) must fit. Larger files go in pieces. |
| Exec stdout / stderr | 512 KB each, then `truncated: true` | Never trust cut output as data. Large reads go in chunks; a shell tool for a model can show cut output with a note. |
| One process argument on Linux | 128 KiB (`MAX_ARG_STRLEN`) | Agent37 runs your command as `sh -c` with the text split across several arguments, so an exec doesn't hit this, though the text is still in the process's arguments ([readable by other users](untrusted-code.md#code-you-dont-trust-at-all)). If *you* wrap it (`python3 -c "<command>"`), you hit the limit. Pass large input on stdin. |
| Exec wait | up to 900 s, then 504 | A 504 does not mean the command stopped. |
| `idle_timeout_seconds` | 300 to 259200 | 300 s is the cheapest setting that still sleeps. |

Commands run with `sh -c` (dash on the base image) as the image's default user (`node` on Agent37's images), or as root with `"user": "root"`.

## Repeat what didn't run, resend what did

Two different situations look alike:

- **Refused before running.** `409` or `503` with code `try_again` (the instance is waking, falling asleep or moving host, or already runs 48 commands, the per-instance limit), and `503 wake_failed` or `wake_timeout`. The command never started, so the client repeats it, waiting about a minute in all (`RETRY_WAITS_MS`: 0.5, 1, 2, 4, 8, 15, 15, 15 s). We measured `try_again` lasting close to a minute after a host change.
- **Maybe running.** A dropped connection, or `504` after 15 minutes. The command may be running or finished. Sending it again blindly would run it twice (`npm install` twice is fine; `INSERT` twice is not).

For the second case, exec has a `name`: "send the identical request again with the same `name`: you get that run's result, waiting for it if it is still running, and the command does not run a second time" ([exec docs](https://www.agent37.com/docs/agents-api/exec.md)). Agent37 remembers a name while its command runs and for 5 minutes after. The client gives every exec its own name and resends the identical request up to three times after a dropped connection or a 504; only then does it fail with "the command may still be running". We measured it: a `sleep 12` whose connection was cut at 2.5 s, resent under its name, returned its result and ran once.

A stopped instance (not sleeping) refuses exec with `400 invalid_request` before running anything. `Agent37Instance` then starts it and sends the command again; `Agent37Sandbox.start()` does the same on reconnect.

## Keep the key out of errors

The client builds error messages from the HTTP status and the error code only, never from the response body, the request headers or the command. A command can carry file content, and a response can echo it.

## Long requests

Node's `fetch` stops waiting for response headers after five minutes, but an exec can take fifteen. The client uses `https.request` with TCP keep-alive and its own 915 s deadline instead.

## Round trips are the cost

Every exec is one HTTPS round trip, and that dominates. Measured from a server far from Agent37 (p50): a raw exec of `true` 675 ms, `executeCommand` through the supervisor 881 ms, a 2 KB `writeFile` 652 ms, an `editFile` 790 ms. From a server near Agent37's hosts the absolute numbers are smaller, but the shape holds:

- Batch work into one command where you can (`cd app && npm install && npm run build`, not three calls).
- Write many files at once: 20 small files took 12.9 s one after another and 1.5 s six at a time. `Agent37Instance.writeFiles` and `Agent37Sandbox.writeFiles` do six at a time.
- The supervisor behind `Agent37Sandbox.executeCommand` adds about 200 ms per command. It buys a per-command timeout, cancellation and exact exit codes. Agent37's exec has no `cwd`, `env`, `timeout` or `stdin` fields (they're ignored), so without it you'd build those into the command yourself.

## Parallel tool calls

Mastra runs the tool calls of one model step at the same time. An agent that writes a file and runs it in the same step can run the old file (we saw this happen in `examples/mastra-workspace.ts`). The example tools in `examples/tools` put changes to one file in line, in the order the model asked for them, but it can't order an edit against a command. If that matters, say in the instructions: "run a file only after the step that changed it".
