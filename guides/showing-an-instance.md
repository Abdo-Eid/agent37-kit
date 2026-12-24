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
const { entries, more } = parseFileList(view.files.stdout);
```

Four rules make the difference:

- **One exec per view.** `runTogether` runs several scripts in one request and gives each its own exit code and output. `listProcesses()` and `listFiles()` are the same for one piece.
- **"Running" comes from the process, not from its port.** `listProcesses` checks that the process ID still belongs to the process it started (by its start time), which takes no time and can't hang. Ask the port only when you need to know that a server answers: `startProcess` already waits for that when it starts one, and `ensureProcess` does when you are about to show it.
- **Check the state in parallel, not first.** `info()` (`GET /v1/instances/{id}`) doesn't wake a sleeping instance and doesn't count as activity: we read it four times over 20 seconds on a sleeping instance and it stayed asleep. Read it alongside the exec when the instance is probably awake; read it first, alone, only when you must not wake a sleeper (a panel opened on an idle project).
- **Load once per change.** Two tabs that show parts of the same view should share one answer, and refresh when something changed (a chat turn ended, the user pressed Refresh), not on a timer: an exec counts as activity, so a timer keeps the instance awake and billed.

## Usage meters without an exec

`box.metrics()` (`GET /v1/instances/{id}/metrics`, [docs](https://www.agent37.com/docs/agents-api/metrics.md)) returns CPU, memory and disk use, sampled about once a minute on the host, with the instance's limits. It is read from Agent37, not from the instance, so it costs no exec and doesn't wake anything. It measures the container's working set and the data disk, which is what the limits apply to; `free` and `df` inside the instance can see different numbers. Memory is empty on `vm` and `performance` instances: read it with `free` there.

## Show what you already know first

Your server started the servers and wrote most of the files, so it can draw the panel from its own records at once and fill in live status when the exec returns. With Agent37's status webhooks ([docs](https://www.agent37.com/docs/agents-api/webhooks.md)) you can also keep "awake or asleep" in your database and skip even the state read.
