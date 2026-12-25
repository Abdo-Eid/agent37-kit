# Showing an instance in your UI

**In short.** A builder usually has a panel next to the chat: is the project's instance awake, which servers run, what files there are, what a server printed. It is the part of your app that talks to the instance most often, and how it asks decides whether it opens in under a second or in several. Send one exec per view, don't check ports to see what is running, and load again only when something changed. Show what your server already knows while the exec is on its way.

## Why a panel gets slow

Every exec (one command run on the instance) is one HTTPS round trip to Agent37. That is about 0.7 s from a server far from its hosts, and less from a near one. A panel that asks for each piece separately pays that again and again.

This pattern is common:

1. Ask whether the instance is asleep.
2. Then list the servers, checking each one's port with `curl -m 5`, and list the files, in two execs at once.
3. Then ask again whether it is asleep, and exec once more for the selected server's log.

The steps wait for each other. A server that accepts connections and never answers makes it much worse, because a port check waits for its whole timeout.

## The fast way: one exec per view

Load the same view as one exec, with the state check in parallel:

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

Four rules make the difference.

## One exec per view

`runTogether` runs several scripts in one request and gives each its own exit code and output. `listProcesses()` and `listFiles()` are the same for one piece. A view that shows servers started with `&` can add `listServersScript()` (from `scripts.ts`) as another part, and read it with `parseServerList`.

## "Running" comes from the process, not from its port

`listProcesses` checks that the process ID still belongs to the process it started, by comparing its start time. That takes no time and can't hang.

Ask the port only when you need to know that a server answers. `startProcess` already waits for that when it starts one, and `ensureProcess` does when you are about to show it.

## Ask about the state only when the answer changes what you do

`info()` (`GET /v1/instances/{id}`) doesn't wake a sleeping instance and doesn't count as activity.

- When your app knows the instance is awake (a reply just used a tool), skip it.
- When someone just looks at an idle project, read it first. Show the last snapshot, marked asleep, instead of waking the instance.

See "Which calls each situation needs" in [platform patterns](platform-patterns.md).

## Load once per change

Two tabs that show parts of the same view should share one answer. Refresh when something changed (a chat turn ended, the user pressed Refresh), not on a timer. An exec counts as activity, so a timer keeps the instance awake and billed.

## Usage meters, if you want them: two more lines in the same exec

Many apps don't need meters at all. If yours does, memory and disk come cheapest from the exec the view already sends. Inside an Agent37 container, `free` and `df` report the container's own numbers, not the host's.

The memory total is the instance's own limit. The page cache (memory Linux uses to hold recently used files) doesn't inflate "used". The kernel's cgroup files (`/sys/fs/cgroup/memory.current`) don't exist in these containers, so don't build on them.

Add a part to `runTogether`:

```ts
usage: `free -b | awk 'NR==2{print $3, $2}'; df -B1 --output=used,size /home/node | tail -1`,
// stdout: "362500096 4294967296\n315715584 4319256576"
```

## `metrics()` is for history, not for a live meter

`box.metrics()` calls `GET /v1/instances/{id}/metrics` ([docs](https://www.agent37.com/docs/agents-api/metrics.md)). Its limits as a meter:

- It is sampled about once a minute on the host.
- It is empty for the first couple of minutes of a new instance.
- It reports a smaller memory figure than `free`.
- It has no memory on `vm` and `performance` instances.

Agent37's resize docs say it shows the instance's real working set (the memory it actually needs), which is the number to size against.

It also has strengths. It costs no exec, can be read while the instance sleeps (only disk keeps reporting then), and keeps 14 days. That suits a usage chart or a billing view. If you call it next to a view, load it separately, so a slow answer can't hold the view back.

## Stream a file to the UI from the model, write it to the instance once

It is tempting to show a file "as it is written" by watching it grow on the instance. Don't. Agent37's edge (the server in front of the instance) holds an upload until it is complete ([measured](files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server)), so there is nothing to stream. The one program that does see a half-written file is the dev server, which then shows a build error in the preview ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)).

The content exists before the instance gets it: it is the model's output, and it reaches your server first. Mastra streams a tool call's arguments while the model generates them: `tool-call-input-streaming-start`, then `tool-call-delta` chunks with the next piece of the arguments. Forward those to the browser and render the file as it is typed. When the call is complete, the tool writes the whole file once with `writeFile`, which lands whole:

```text
model writes write_file({ path: "src/App.jsx", content: "…" })
  ├─ tool-call-delta chunks ──► browser: the file appears as it is typed (optimistic)
  └─ the call is complete   ──► writeFile() once ──► the dev server sees one finished file
```

If the tool call fails, replace the optimistic view with the error or the file's real content.

A user's own upload works the same way: show the progress and a preview from the browser's copy, and let the instance receive the finished file.

## Show what you already know first

Your server started the servers and wrote most of the files. So it can draw the panel from its own records at once, and fill in live status when the exec returns.

With Agent37's status webhooks ([docs](https://www.agent37.com/docs/agents-api/webhooks.md)) you can also keep "awake or asleep" in your database and skip even the state read.

## Measured

- **Round trip:** one exec is about 0.7 s from a server far from Agent37's hosts.
- **Test project for the load times:** 300 files and two servers, one of which accepts connections and never answers.
- **Piece by piece:** 7.2 s (median of 5), most of it the one hung server. The first state check alone took 0.3 s. Without the hung server it is still about 2.9 s.
- **One exec plus the state check in parallel:** 0.9 s for the same view.
- **`info()` on a sleeping instance:** read four times over 20 seconds, and it stayed asleep.
- **Memory and disk** on a default instance with 4 GB and a 4 GB disk:

| | `free -b` (used / total) | `df` on `/home/node` (used) | `metrics()` (last sample) |
|---|---|---|---|
| idle | 32 MB / 4 GB | 1 MB | (no samples yet) |
| after writing and reading 300 MB | 32 MB / 4 GB (page cache not counted) | 316 MB | |
| a process holding 200 MB | 362 MB / 4 GB | 316 MB | 259 MB memory, 316 MB disk |
