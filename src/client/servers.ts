// The servers running on an instance, found the way Linux knows them: `ss`
// lists the listening ports and their processes, and /proc gives each one's
// command, folder, start time and output. Nothing is saved anywhere, so this
// sees a server however it was started: `npm run dev &` in a model's shell
// command, startProcess (background.ts), or the image itself. It is the native
// alternative to background.ts's named processes; see
// guides/processes-hooks-and-sleep.md for when to use which.
//
// Measured on agent37-base (2026-12-25), for `cd a && PORT=5101 npm run dev &`
// run through a shell tool: the process group's leader is gone by the time the
// command returns, so the useful process is the topmost one below init (pid 1),
// here `npm run dev`, whose folder is the app's. `ps` isn't installed; `ss` is.
import { Agent37Error } from '../errors.js';
import { quote } from './shell.js';

/** A listening TCP port and the program behind it. */
export interface ListeningServer {
  port: number;
  /** The address it listens on: `0.0.0.0`, `*`, `127.0.0.1`, `[::]`… */
  address: string;
  /**
   * Whether Agent37's edge can reach it: false for a server listening only on
   * 127.0.0.1 or ::1 (Vite's default without `--host`), which a preview link can't show.
   */
  reachable: boolean;
  /** The listening process. Missing for one this user can't see (another user's, or the platform's own). */
  pid?: number;
  /**
   * The topmost process below init in its parent chain: for `npm run dev &`,
   * `npm run dev` itself. Stopping it and its children stops the server, and
   * everything else that command started: two servers under one
   * `concurrently` share it. For the image's own programs (session 1) it is
   * the listening process itself.
   */
  topPid?: number;
  /**
   * Started by a command that is still running (an exec that hasn't
   * returned yet, like `npm run dev & sleep 8; curl …`). `topPid`, `command`
   * and `cwd` are left out until it returns: they would name the exec itself.
   */
  inRunningCommand?: boolean;
  /**
   * The top process's command line, argument by argument. Some programs
   * rewrite theirs as one string: npm shows `['npm run dev']` (measured), which
   * `startServerScript` runs through `sh -c`. Variables set inline
   * (`PORT=3001 npm run dev`) aren't part of it.
   */
  command?: string[];
  /** The top process's folder. */
  cwd?: string;
  /**
   * Where the top process writes its output and its errors: a file, `/dev/null`
   * or a pipe. (The top process, not the listener: under `concurrently` the
   * listener writes into a pipe.) A file that was deleted ends in " (deleted)":
   * its output is lost.
   */
  output?: string;
  errors?: string;
  /** With `logLines`: the end of what it printed, output then errors, when those are files. */
  log?: string;
  /** When the listening process started, epoch seconds. A new value means it was restarted. */
  startedAt?: number;
}

export interface ServerList {
  /**
   * Linux's id for this boot of the instance. A different one means it booted
   * fresh since (restart, update, or a wake that couldn't restore memory), so
   * every program from before is gone.
   */
  bootId: string;
  servers: ListeningServer[];
}

export interface ListServersOptions {
  /**
   * The folder where the job runner keeps its files (client/jobs.ts), absolute.
   * A server started by a job that is still running, like a foreground
   * `npm run dev` still inside its wait, sits under the job's own `sh`
   * processes; their command lines name this folder, so the climb stops below
   * them, at `npm run dev`.
   */
  jobsDir?: string;
  /** Also send the last this many lines of each server's output and errors (20 KB each at most). */
  logLines?: number;
}

/** The shell for one look at every listening server. Parse with `parseServerList`. */
export function listServersScript(options: ListServersOptions = {}): string {
  const { jobsDir, logLines = 0 } = options;
  if (jobsDir !== undefined && (!jobsDir.startsWith('/') || !/^[\w./-]+$/.test(jobsDir))) {
    throw new Agent37Error('jobsDir must be an absolute plain path', 'INVALID_ARGUMENT');
  }
  if (!Number.isInteger(logLines) || logLines < 0) throw new Agent37Error('logLines must be 0 or more', 'INVALID_ARGUMENT');
  // A job's own processes: their command line names the jobs folder.
  const isJob = jobsDir ? `tr '\\0' ' ' < "/proc/$up/cmdline" 2>/dev/null | grep -qF ${quote(`${jobsDir.replace(/\/$/, '')}/`)} && break` : ':';
  // The end of a file the top process writes to (not a pipe or a terminal: reading those would wait).
  const tail = logLines ? `t() { [ -f "$1" ] && tail -n ${logLines} "$1" 2>/dev/null | tail -c 20000; }` : 't() { :; }';
  return `command -v ss > /dev/null || { echo "This image has no ss (iproute2), which is needed to list the servers." >&2; exit 1; }
${tail}
printf 'boot\\t%s\\t%s\\t%s\\n' "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" "$(sed -n 's/^btime //p' /proc/stat)" "$(getconf CLK_TCK 2>/dev/null || echo 100)"
b64() { printf %s "$1" | base64 -w0; }
ss -ltnpH 2>/dev/null | while read -r _ _ _ local _ users; do
  port=\${local##*:}; addr=\${local%:*}
  pid=$(printf '%s' "$users" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p')
  if [ -z "$pid" ] || [ ! -r "/proc/$pid/stat" ]; then printf 'port\\t%s\\t%s\\n' "$port" "$addr"; continue; fi
  s=$(cat "/proc/$pid/stat"); set -- \${s##*) }; sid=$4; start=\${20}
  # Climb to the topmost process below init. Not for the image's own programs (session 1), whose
  # top is its entrypoint; and a chain that reaches agent37-init is still inside a running exec.
  top=$pid; busy=0
  if [ "$sid" != 1 ]; then
    while s=$(cat "/proc/$top/stat" 2>/dev/null); do
      set -- \${s##*) }; up=$2; [ "$up" -gt 1 ] 2>/dev/null || break
      ${isJob}
      u=$(cat "/proc/$up/stat" 2>/dev/null) || break; c=\${u#*(}; c=\${c%%)*}
      [ "$c" = agent37-init ] && { busy=1; break; }
      top=$up
    done
  fi
  printf 'port\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$port" "$addr" "$pid" "$top" "$start" \\
    "$(b64 "$(readlink "/proc/$top/cwd" 2>/dev/null)")" "$(b64 "$(readlink "/proc/$top/fd/1" 2>/dev/null)")" \\
    "$(base64 -w0 < "/proc/$top/cmdline" 2>/dev/null)" "$busy" "$(b64 "$(readlink "/proc/$top/fd/2" 2>/dev/null)")" \\
    "$( { t "/proc/$top/fd/1"; [ "$(readlink "/proc/$top/fd/2")" = "$(readlink "/proc/$top/fd/1")" ] || t "/proc/$top/fd/2"; } | base64 -w0)"
done`;
}

const fromBase64 = (text: string | undefined) => Buffer.from(text ?? '', 'base64').toString('utf8');

/**
 * The arguments of a /proc cmdline. npm rewrites its title as one string,
 * padded with spaces, and can drop the `--` that sends flags on to the
 * script (measured 2026-12-25): `npm run dev -- --port 5203` may read
 * `npm run dev --port 5203`, `npm start -- --port 5403` reads
 * `npm start --port 5403`, and `npx srv --port 5405` reads
 * `npm exec srv --port 5405`. The `--` is put back, or a rerun would give the
 * flags to npm. What npm drops entirely can't come back: `npm --prefix app …`
 * reads without its `--prefix app`.
 */
function commandOf(cmdline: string): string[] {
  const args = cmdline.split('\0').map(arg => arg.trimEnd()).filter(Boolean);
  if (args.length !== 1) return args;
  const exec = /^npm exec (\S+) (-.*)$/.exec(args[0]!);
  if (exec) return [`npm exec -- ${exec[1]} ${exec[2]}`];
  const script = /^(npm (?:(?:run|run-script) \S+|start|test|stop|restart)) (?!-- )(-.*)$/.exec(args[0]!);
  return script ? [`${script[1]} -- ${script[2]}`] : args;
}

/** Read the output of `listServersScript`. A port listening on IPv4 and IPv6 is one entry. */
export function parseServerList(stdout: string): ServerList {
  let bootId = '';
  let bootTime = 0;
  let ticks = 100;
  const byKey = new Map<string, ListeningServer>();
  for (const line of stdout.split('\n')) {
    const fields = line.split('\t');
    if (fields[0] === 'boot') {
      bootId = fields[1] ?? '';
      bootTime = Number(fields[2]) || 0;
      ticks = Number(fields[3]) || 100;
      continue;
    }
    if (fields[0] !== 'port') continue;
    const [, port, address = '', pid, top, start, cwd, output, command, busy, errors, log] = fields;
    const server: ListeningServer = {
      port: Number(port), address, reachable: !/^(127\.|\[::1\]|::1$|localhost)/.test(address),
    };
    if (pid) {
      server.pid = Number(pid);
      server.output = fromBase64(output) || undefined;
      if (bootTime && start) server.startedAt = bootTime + Number(start) / ticks;
      if (busy === '1') {
        server.inRunningCommand = true;
      } else {
        server.topPid = Number(top);
        server.command = commandOf(fromBase64(command));
        server.cwd = fromBase64(cwd) || undefined;
        server.errors = fromBase64(errors) || undefined;
        if (log) server.log = fromBase64(log);
      }
    }
    if (!Number.isInteger(server.port)) continue;
    const key = `${server.port}:${server.pid ?? ''}`;
    const known = byKey.get(key);
    if (known) known.reachable ||= server.reachable;
    else byKey.set(key, server);
  }
  return { bootId, servers: [...byKey.values()].sort((a, b) => a.port - b.port) };
}

function checkPid(pid: number): void {
  if (!Number.isInteger(pid) || pid < 2) throw new Agent37Error('Expected a process ID above 1', 'INVALID_ARGUMENT');
}

/**
 * The shell that stops a process and every process under it: TERM, then KILL
 * for what is left after 5 s. Exits 3 when there is no such process. Give it a
 * server's `topPid`, so `npm run dev` goes with the `vite` it started.
 */
export function stopServerScript(pid: number): string {
  checkPid(pid);
  return `T=${pid}; [ -r /proc/$T/stat ] || { echo "No process $T." >&2; exit 3; }
all=$T; new=$T
while [ -n "$new" ]; do
  next=""
  for f in /proc/[0-9]*/stat; do
    s=$(cat "$f" 2>/dev/null) || continue; p=\${s%% *}; set -- \${s##*) }
    for n in $new; do [ "$2" = "$n" ] && next="$next $p"; done
  done
  all="$all $next"; new=$next
done
kill -TERM $all 2>/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do
  alive=""; for p in $all; do [ -e "/proc/$p" ] && alive="$alive $p"; done
  [ -z "$alive" ] && exit 0; sleep 0.5
done
kill -KILL $alive 2>/dev/null; exit 0`;
}

/** How `startServerScript` exits when it was given a port and the server didn't come up. */
export const START_SERVER_EXIT = {
  /** It ended before it listened. stderr has the end of its log. */
  stopped: 4,
  /** It still runs, but didn't listen within the wait. stderr has the end of its log. */
  notListening: 5,
} as const;

export interface StartServerOptions {
  /** The command, as a `ListeningServer` reported it. */
  command: string[];
  /** Absolute folder it starts in. */
  cwd: string;
  /** File for its output and errors, so they can be read after it stops. */
  log: string;
  /** Wait until the server listens on this port, or fail with the end of its log. */
  port?: number;
  /** How long to wait for the port. Default 60. */
  waitSeconds?: number;
}

/**
 * The shell that starts a server again, detached from the exec, with its
 * output in `log`. Use the `command` and `cwd` a `ListeningServer` reported.
 * Prints the new process ID. With `port`, it waits until the server listens
 * there (its own processes, not another program on that port), and otherwise
 * exits with a `START_SERVER_EXIT` code. This is for your own code, such as a
 * "start again" button; a model's commands go through jobs (jobs.ts), where an
 * open port doesn't end the wait.
 */
export function startServerScript(options: StartServerOptions): string {
  const { command, cwd, log, port, waitSeconds = 60 } = options;
  if (!Array.isArray(command) || !command.length) throw new Agent37Error('Expected a command', 'INVALID_ARGUMENT');
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Agent37Error('Expected a port from 1 to 65535', 'INVALID_ARGUMENT');
  }
  if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 600) {
    throw new Agent37Error('waitSeconds must be an integer from 1 to 600', 'INVALID_ARGUMENT');
  }
  const detach = 'if command -v setsid > /dev/null; then D=setsid; else D=; fi';
  // One argument with spaces in it is a rewritten title (npm's `npm run dev`): the shell splits it again.
  const argv = command.length === 1 && /\s/.test(command[0]!) ? ['sh', '-c', command[0]!] : command;
  const start = `cd ${quote(cwd)} || exit 1
${detach}
mkdir -p -- "$(dirname -- ${quote(log)})"
$D nohup ${argv.map(quote).join(' ')} > ${quote(log)} 2>&1 < /dev/null &
P=$!; echo $P`;
  if (port === undefined) return start;
  // With setsid the server's processes share the group $P, so only they count; without it, any listener.
  const tail = `tail -n 30 ${quote(log)} >&2`;
  return `${start}
up() { ss -ltnpH "sport = :${port}" 2>/dev/null | while read -r _ _ _ _ _ users; do
  [ -z "$D" ] && { echo y; break; }
  pid=$(printf '%s' "$users" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p'); [ -n "$pid" ] || continue
  s=$(cat "/proc/$pid/stat" 2>/dev/null) || continue; set -- \${s##*) }; [ "$3" = "$P" ] && { echo y; break; }
done; }
# Not \`kill -0\`: an ended child the shell hasn't reaped yet is a zombie, which kill still finds.
alive() { s=$(cat "/proc/$P/stat" 2>/dev/null) || return 1; set -- \${s##*) }; [ "$1" != Z ]; }
end=$(( $(date +%s) + ${waitSeconds} ))
while :; do
  [ -n "$(up)" ] && exit 0
  alive || { echo "It stopped before it listened on port ${port}. The end of its log:" >&2; ${tail}; exit ${START_SERVER_EXIT.stopped}; }
  [ "$(date +%s)" -ge "$end" ] && { echo "It still runs, but didn't listen on port ${port} within ${waitSeconds} s. The end of its log:" >&2; ${tail}; exit ${START_SERVER_EXIT.notListening}; }
  sleep 0.5
done`;
}
