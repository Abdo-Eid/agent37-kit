// Long-running processes (a dev server, a watcher, a long build), as shell
// scripts sent in one exec each. Agent37Instance sends them; you can also send
// them with your own exec.
//
// Agent37's exec can start a command in the background by itself
// (`background: true`), but it throws the output away and can't tell whether a
// server came up. These scripts start the command, keep its output in a log
// file, and (given a port) wait until the port answers, all in one request.
//
// A process is known by its name. Its files live in <state>/processes:
//   <name>.sh     the command, so it can be started again
//   <name>.pid    the process ID and its start time
//   <name>.log    what it printed
//   <name>.port   the port it serves, if any
//   <name>.boot   present when the boot hook should start it again
//
// A stopped or restarted instance loses its processes (a sleeping one keeps
// them). Agent37's base and agent images run ~/.agent37/hooks/post-restart.sh
// as the default user on every boot; `restartOnBoot` adds one line there that
// starts every process marked `.boot`.
import { Agent37Error } from '../errors.js';
import { quote } from './shell.js';

/** Prefixes of the variables Agent37 puts in every instance's environment. */
export const PLATFORM_ENV_PREFIXES = ['AGENT37_', 'OPENCLAW_'] as const;

/** Where process files live by default, relative to the user's home. */
export const DEFAULT_STATE_DIR = '.agent37-kit';

/** A process name: lowercase letters, digits, dots, dashes and underscores. */
export const PROCESS_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** Exit codes the process scripts use for failures a caller may handle. Any other non-zero code: it didn't start. */
export const PROCESS_EXIT = { unknown: 3, portTaken: 4 } as const;

export interface StartProcessOptions {
  /** Absolute folder the command starts in. */
  cwd: string;
  /** Wait until this port answers on the instance's address (up to a minute), and remember it. */
  port?: number;
  /** Start it again on every boot (Agent37's post-restart hook). Default false. */
  restartOnBoot?: boolean;
  /**
   * Remove `AGENT37_*` and `OPENCLAW_*` before the command starts, also when
   * the boot hook starts it. Hygiene, not a security boundary
   * (guides/untrusted-code.md).
   */
  stripPlatformEnv?: boolean;
}

/** Shell that unsets every `AGENT37_*` and `OPENCLAW_*` variable in the current shell. */
export const STRIP_PLATFORM_ENV = `for v in $(env | sed -n 's/^\\(${
  PLATFORM_ENV_PREFIXES.map(p => `${p}[A-Za-z0-9_]*`).join('\\|')}\\)=.*/\\1/p'); do unset "$v"; done`;

function invalid(message: string): never {
  throw new Agent37Error(message, 'INVALID_ARGUMENT');
}

function checkName(name: string) {
  if (!PROCESS_NAME.test(name)) invalid('A process name is lowercase letters, digits, dots, dashes and underscores');
}

function stateExpr(stateDir: string): string {
  if (stateDir.startsWith('/')) return quote(stateDir);
  if (stateDir.includes('..') || !/^[\w./-]+$/.test(stateDir)) invalid('stateDir must be absolute or a plain folder under home');
  return `"$HOME"/${quote(stateDir)}`;
}

// Shell functions the scripts share. N is the process name.
const helpers = (name: string, stateDir: string) => `
D=${stateExpr(stateDir)}/processes; N=${quote(name)}
mkdir -p "$D"
# When a process started, in clock ticks since boot (field 22 of /proc/PID/stat; the name before it may hold spaces).
born() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
# Is OUR command still running? The number alone isn't enough: after a restart it may belong to another
# program. Its start time is, and unlike the command line it survives the command's own \`exec\`.
running() { [ -f "$D/$N.pid" ] && read -r P T < "$D/$N.pid" && [ -n "$T" ] && [ "$(born "$P")" = "$T" ]; }
# setsid: its own process group, so it outlives the request (and the hook's timeout) and stops with all its children.
start() { setsid nohup sh "$D/$N.sh" > "$D/$N.log" 2>&1 < /dev/null & P=$!; echo "$P $(born $P)" > "$D/$N.pid"; }
# Is anything of the group left? In "cd app && npm run dev" our sh is gone at once, while the server
# behind it still holds the port for a moment, so a restart waiting on sh alone would find the port taken.
group() { kill -0 -"$P" 2>/dev/null; }
stop() {
  if running; then
    kill -TERM -"$P" 2>/dev/null
    for i in $(seq 50); do group || break; sleep 0.1; done
    group && kill -KILL -"$P" 2>/dev/null && sleep 0.2
  fi
  return 0
}
# The end of the log: at most $1 lines and 20 KB, so one endless line can't fill the 512 KB an exec may print.
log_end() { tail -n "$1" "$D/$N.log" 2>/dev/null | tail -c 20000; }
`;

// Port checks, for a process with a port (read from <name>.port).
const portHelpers = `
command -v curl > /dev/null || { echo "This image has no curl, which is needed to check the port." >&2; exit 1; }
IP=$(hostname -i | cut -d' ' -f1)
# Any answer counts, even an error page: curl exits 7 when nobody listens and 28 when nothing replies in time
# (3 and 6: no usable address, so no answer either). $2: seconds to wait for a reply (default 5).
answers() { curl -s -o /dev/null -m "\${2:-5}" "http://$1:$PORT/"; c=$?; case $c in 3|6|7|28) return 1 ;; esac; }
up() { answers "$IP" "$1"; }
# Wait up to a minute for the port. Each check waits only for what is left of the minute, so a server
# that accepts connections but never replies can't stretch it.
wait_up() {
  begin=$(date +%s)
  while :; do
    left=$(( 60 - ($(date +%s) - begin) )); [ $left -le 0 ] && break; [ $left -gt 5 ] && left=5
    up $left && return 0
    running || { sleep 0.5; up 2 && return 0; echo "The command stopped before port $PORT answered:" >&2; log_end 30 >&2; return 1; }
    [ $(( $(date +%s) - begin )) -ge 3 ] && answers localhost 1 && break # it is up, but only for the instance itself
    sleep 0.3
  done
  if answers localhost 2; then echo "The server only listens on localhost. Start it with host 0.0.0.0." >&2
  else echo "Port $PORT did not answer within a minute:" >&2; log_end 30 >&2; fi
  return 1
}
`;

// What the boot hook runs: start every process marked .boot that isn't running. No waiting:
// the hook has five minutes, and a dev server can take one to answer.
const restartScript = (stateDir: string) => `${helpers('boot', stateDir)}
for f in "$D"/*.boot; do
  [ -f "$f" ] || continue
  N=$(basename "$f" .boot)
  [ -f "$D/$N.sh" ] || continue
  running || start
done
`;

/**
 * Make Agent37's boot hook start the processes marked to restart. Safe to run
 * again; keeps whatever else the hook does. Each state folder gets its own line.
 * https://www.agent37.com/docs/agents-api/instance-lifecycle.md
 */
export function installBootHook(stateDir = DEFAULT_STATE_DIR): string {
  const state = stateExpr(stateDir);
  const mark = `# agent37-kit: restart processes in ${stateDir}`.replaceAll("'", '');
  return `
H="$HOME"/.agent37/hooks; mkdir -p "$H" ${state}
printf %s '${Buffer.from(restartScript(stateDir), 'utf8').toString('base64')}' | base64 -d > ${state}/restart.sh
grep -qF '${mark}' "$H/post-restart.sh" 2>/dev/null || printf '\\n%s\\nsh %s/restart.sh\\n' '${mark}' '${state.replaceAll("'", "'\\''")}' >> "$H/post-restart.sh"
`;
}

function script(command: string, options: StartProcessOptions): string {
  const lines = [`cd ${quote(options.cwd)} || exit 1`, ...(options.stripPlatformEnv ? [STRIP_PLATFORM_ENV] : []), command];
  return Buffer.from(lines.join('\n') + '\n', 'utf8').toString('base64');
}

/**
 * Start a process under `name`, replacing the one that had that name. With a
 * port, wait until it answers on the instance's address and print the log's
 * last lines; fail (exit 1, reason on stderr) if it stops first, answers only
 * on localhost, or the port is taken by another program. Without a port, look
 * once after a second and say whether it is still running.
 *
 * The command must stay in the foreground: one ending in `&` exits at once
 * and leaves a process nothing tracks, so it is refused. Prefer `exec` for the
 * last command (`cd app && exec npm run dev`), so stopping it reaches it directly.
 */
export function startProcess(name: string, command: string, options: StartProcessOptions, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  if (/&\s*$/.test(command) && !/&&\s*$/.test(command)) {
    invalid('Leave out the trailing "&": startProcess keeps the command running in the background itself.');
  }
  const { port, restartOnBoot } = options;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) invalid('port must be 1-65535');
  return `${helpers(name, stateDir)}${port ? `PORT=${port}\n${portHelpers}` : ''}
stop
${port ? `up 2 && { echo "Port ${port} is already used by another program." >&2; exit ${PROCESS_EXIT.portTaken}; }` : ''}
printf %s '${script(command, options)}' | base64 -d > "$D/$N.sh"
printf %s '${Buffer.from(command, 'utf8').toString('base64')}' > "$D/$N.cmd"
${port ? `echo ${port} > "$D/$N.port"` : `rm -f "$D/$N.port"`}
${restartOnBoot ? `: > "$D/$N.boot"\n${installBootHook(stateDir)}` : `rm -f "$D/$N.boot"`}
start
${port ? 'wait_up || exit 1' : 'sleep 1; running && echo "(still running)" || echo "(already exited)"'}
log_end 15
`;
}

/** Stop a process and forget it, so the boot hook won't start it again. Prints "stopped". */
export function stopProcess(name: string, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  return `${helpers(name, stateDir)}
stop
rm -f "$D/$N.sh" "$D/$N.pid" "$D/$N.port" "$D/$N.boot" "$D/$N.cmd"
echo stopped
`;
}

/**
 * One line of JSON about a process: `{"known":true,"running":true,"port":5173,"startedAt":1700000000}`,
 * or `{"known":false}` when nothing was started under that name.
 */
export function processStatus(name: string, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  return `${helpers(name, stateDir)}
[ -f "$D/$N.sh" ] || { echo '{"known":false}'; exit 0; }
R=false; running && R=true
PT=$(cat "$D/$N.port" 2>/dev/null); S=$(stat -c %Y "$D/$N.pid" 2>/dev/null || echo 0)
echo "{\\"known\\":true,\\"running\\":$R,\\"port\\":\${PT:-null},\\"startedAt\\":$S}"
`;
}

/** A process as `listProcesses` reports it. */
export interface ProcessEntry {
  name: string;
  /** Our process is alive (by process ID and start time, not by asking its port). */
  running: boolean;
  port: number | null;
  /** When it was last started, epoch seconds. */
  startedAt: number;
  restartOnBoot: boolean;
  /** The command as it was given to `startProcess`. */
  command: string;
}

/**
 * Every known process, one tab-separated line each: name, running, port,
 * started-at, boot mark, base64 command. It asks no port, so it costs one
 * quick exec however many servers there are, and a hung server can't slow it.
 * Parse with `parseProcessList`.
 */
export function listProcesses(stateDir = DEFAULT_STATE_DIR): string {
  return `${helpers('list', stateDir)}
for F in "$D"/*.sh; do
  [ -f "$F" ] || continue
  N=$(basename "$F" .sh)
  R=0; running && R=1
  B=0; [ -f "$D/$N.boot" ] && B=1
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$N" "$R" "$(cat "$D/$N.port" 2>/dev/null)" \\
    "$(stat -c %Y "$D/$N.pid" 2>/dev/null || echo 0)" "$B" "$(cat "$D/$N.cmd" 2>/dev/null)"
done
`;
}

export function parseProcessList(stdout: string): ProcessEntry[] {
  return stdout.split('\n').filter(Boolean).map(line => {
    const [name = '', running, port, startedAt, boot, command = ''] = line.split('\t');
    return {
      name, running: running === '1', port: port ? Number(port) : null, startedAt: Number(startedAt) || 0,
      restartOnBoot: boot === '1', command: Buffer.from(command, 'base64').toString('utf8'),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** The last `lines` lines of a process's output, 20 KB at most. */
export function processLogs(name: string, lines = 100, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  if (!Number.isInteger(lines) || lines < 1) invalid('lines must be a positive integer');
  return `${helpers(name, stateDir)}
log_end ${lines}
`;
}

/**
 * Make sure a known process runs, starting it with its saved command if not,
 * and (if it has a port) that the port answers. Fails for a name nothing was
 * started under. Prints when it was started, so a caller can tell a new start
 * from the old one.
 */
export function ensureProcess(name: string, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  return `${helpers(name, stateDir)}
[ -f "$D/$N.sh" ] || { echo "Nothing was started under the name $N." >&2; exit ${PROCESS_EXIT.unknown}; }
PORT=$(cat "$D/$N.port" 2>/dev/null)
if [ -n "$PORT" ]; then
${portHelpers}
  if running; then
    up || wait_up || exit 1
  else
    # Ours is gone; something else answering there is not ours to show.
    up 2 && { echo "Port $PORT is answered by another program, not by $N." >&2; exit ${PROCESS_EXIT.portTaken}; }
    start
    wait_up || exit 1
  fi
else
  running || start
fi
stat -c %Y "$D/$N.pid" 2>/dev/null || true
`;
}

/**
 * Stop a known process and start it again with its saved command, port and
 * boot setting, waiting for its port like `startProcess`. Unlike
 * `stopProcess` + `startProcess`, the caller needn't know the command. Fails
 * for a name nothing was started under. Prints the log's last lines.
 */
export function restartProcess(name: string, stateDir = DEFAULT_STATE_DIR): string {
  checkName(name);
  return `${helpers(name, stateDir)}
[ -f "$D/$N.sh" ] || { echo "Nothing was started under the name $N." >&2; exit ${PROCESS_EXIT.unknown}; }
PORT=$(cat "$D/$N.port" 2>/dev/null)
stop
if [ -n "$PORT" ]; then
${portHelpers}
  up 2 && { echo "Port $PORT is answered by another program, not by $N." >&2; exit ${PROCESS_EXIT.portTaken}; }
  start
  wait_up || exit 1
else
  start
  sleep 1; running && echo "(still running)" || echo "(already exited)"
fi
log_end 15
`;
}
