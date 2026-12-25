# Showing an instance in your UI

A builder usually has a panel next to the chat: is the project's instance awake, which servers run, what files there are, what a server printed. That panel is the part of your app that talks to the instance most often, and how it asks decides whether it opens in under a second or in several.

## Why a panel gets slow

Every exec is one HTTPS round trip to Agent37, about 0.7 s from a server far from its hosts (less from a near one). A panel that asks for each piece separately pays that again and again. The pattern below is common, and we measured it on a project with 300 files and two servers, one of which accepts connections and never answers:

1. Ask whether the instance is asleep (0.3 s).
2. Then list the servers, checking each one's port with `curl -m 5`, and list the files, in two execs at once.
3. Then ask again whether it is asleep, and exec once more for the selected server's log.

That took **7.2 s** (median of 5), and most of it was the one hung server: a port check waits for its whole timeout. Without the hung server it is still about 2.9 s, because the steps wait for each other.

## The fast way: one exec per view

The same view, loaded as one exec plus the state check in parallel, took **0.9 s**:

```ts
import { listFilesScript, listProcessesScript, parseFileList, parseProcessList, processLogsScript } from './lib/agent37/scripts.js';

const [info, view] = await Promise.all([
  box.info(),                                             // doesn't wake it, isn't activity
  box.runTogether({                                       // one exec, the parts run at the same time
    processes: listProcessesScript(),
    files: listFilesScript('/home/node/app', { max: 2000 }),
    log: processLogsScript('web', 200),
  }),
]);
const processes = parseProcessList(view.processes.stdout); // [{ name, running, port, startedAt, command }]
const { entries, more } = parseFileList(view.files.stdout, 2000); // the same max, so `more` is right
```

Four rules make the difference:

- **One exec per view.** `runTogether` runs several scripts in one request and gives each its own exit code and output. `listProcesses()` and `listFiles()` are the same for one piece.
- **"Running" comes from the process, not from its port.** `listProcesses` checks that the process ID still belongs to the process it started (by its start time), which takes no time and can't hang. Ask the port only when you need to know that a server answers: `startProcess` already waits for that when it starts one, and `ensureProcess` does when you are about to show it.
- **Ask about the state only when the answer changes what you do.** `info()` (`GET /v1/instances/{id}`) doesn't wake a sleeping instance and doesn't count as activity: we read it four times over 20 seconds on a sleeping instance and it stayed asleep. When your app knows the instance is awake (a reply just used a tool) skip it; when someone just looks at an idle project, read it first and show the last snapshot, marked asleep, instead of waking the instance. See "Which calls each situation needs" in [platform patterns](platform-patterns.md).
- **Load once per change.** Two tabs that show parts of the same view should share one answer, and refresh when something changed (a chat turn ended, the user pressed Refresh), not on a timer: an exec counts as activity, so a timer keeps the instance awake and billed.

## Usage meters, if you want them: two more lines in the same exec

Many apps don't need meters at all. If yours does, memory and disk come cheapest from the exec the view already sends. Inside an Agent37 container `free` and `df` report the container's own numbers, not the host's. Measured on a default instance with 4 GB and a 4 GB disk:

| | `free -b` (used / total) | `df` on `/home/node` (used) | `metrics()` (last sample) |
|---|---|---|---|
| idle | 32 MB / 4 GB | 1 MB | (no samples yet) |
| after writing and reading 300 MB | 32 MB / 4 GB (page cache not counted) | 316 MB | |
| a process holding 200 MB | 362 MB / 4 GB | 316 MB | 259 MB memory, 316 MB disk |

The total is the instance's own limit, and the page cache doesn't inflate "used". The kernel's cgroup files (`/sys/fs/cgroup/memory.current`) don't exist in these containers, so don't build on them. Add a part to `runTogether`:

```ts
usage: `free -b | awk 'NR==2{print $3, $2}'; df -B1 --output=used,size /home/node | tail -1`,
// stdout: "362500096 4294967296\n315715584 4319256576"
```

`box.metrics()` (`GET /v1/instances/{id}/metrics`, [docs](https://www.agent37.com/docs/agents-api/metrics.md)) is for history, not for a live meter. It is sampled about once a minute on the host, is empty for the first couple of minutes of a new instance, reports a smaller memory figure than `free` (259 MB against 362 MB above), and has no memory on `vm` and `performance` instances. Agent37's resize docs say it shows the instance's real working set, the number to size against. Its strengths: it costs no exec, can be read while the instance sleeps (only disk keeps reporting then), and keeps 14 days, which suits a usage chart or a billing view. If you call it next to a view, load it separately, so a slow answer can't hold the view back.

## Stream a file to the UI from the model, write it to the instance once

It is tempting to show a file "as it is written" by watching it grow on the instance. Don't: Agent37's edge holds an upload until it is complete ([measured](files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server)), so there is nothing to stream. And the one program that does see a half-written file is the dev server, which then shows a build error in the preview ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)).

The content exists before the instance gets it: it is the model's output, and it reaches your server first. Mastra streams a tool call's arguments while the model generates them (`tool-call-input-streaming-start`, then `tool-call-delta` chunks with the next piece of the arguments). Forward those to the browser and render the file as it is typed. When the call is complete, the tool writes the whole file once with `writeFile`, which lands whole:

```text
model writes write_file({ path: "src/App.jsx", content: "…" })
  ├─ tool-call-delta chunks ──► browser: the file appears as it is typed (optimistic)
  └─ the call is complete   ──► writeFile() once ──► the dev server sees one finished file
```

If the tool call fails, replace the optimistic view with the error or the file's real content. A user's own upload works the same way: show the progress and a preview from the browser's copy, and let the instance receive the finished file.

## Show what you already know first

Your server started the servers and wrote most of the files, so it can draw the panel from its own records at once and fill in live status when the exec returns. With Agent37's status webhooks ([docs](https://www.agent37.com/docs/agents-api/webhooks.md)) you can also keep "awake or asleep" in your database and skip even the state read.
