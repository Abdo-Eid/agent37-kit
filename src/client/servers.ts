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
   * Where the listening process writes its output: a file, `/dev/null` or a
   * pipe. A file that was deleted ends in " (deleted)": its output is lost.
   */
  output?: string;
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

/** The shell for one look at every listening server. Parse with `parseServerList`. */
export function listServersScript(): string {
  return `command -v ss > /dev/null || { echo "This image has no ss (iproute2), which is needed to list the servers." >&2; exit 1; }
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
      u=$(cat "/proc/$up/stat" 2>/dev/null) || break; c=\${u#*(}; c=\${c%%)*}
      [ "$c" = agent37-init ] && { busy=1; break; }
      top=$up
    done
  fi
  printf 'port\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$port" "$addr" "$pid" "$top" "$start" \\
    "$(b64 "$(readlink "/proc/$top/cwd" 2>/dev/null)")" "$(b64 "$(readlink "/proc/$pid/fd/1" 2>/dev/null)")" \\
    "$(base64 -w0 < "/proc/$top/cmdline" 2>/dev/null)" "$busy"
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
    const [, port, address = '', pid, top, start, cwd, output, command, busy] = fields;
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

/**
 * The shell that starts a command again in the background, detached from the
 * exec, with its output in `log` (so it can be read after it stops). Use the
 * `command` and `cwd` a `ListeningServer` reported. Prints the new process ID.
 */
export function startServerScript(options: { command: string[]; cwd: string; log: string }): string {
  const { command, cwd, log } = options;
  if (!Array.isArray(command) || !command.length) throw new Agent37Error('Expected a command', 'INVALID_ARGUMENT');
  const detach = 'if command -v setsid > /dev/null; then D=setsid; else D=; fi';
  // One argument with spaces in it is a rewritten title (npm's `npm run dev`): the shell splits it again.
  const argv = command.length === 1 && /\s/.test(command[0]!) ? ['sh', '-c', command[0]!] : command;
  return `cd ${quote(cwd)} || exit 1
${detach}
mkdir -p -- "$(dirname -- ${quote(log)})"
$D nohup ${argv.map(quote).join(' ')} > ${quote(log)} 2>&1 < /dev/null &
echo $!`;
}
