// Commands that may outlive the request, like a terminal that can send a
// command to the background. Every command starts detached, with its output
// in log files and its exit code saved when it ends; the exec only waits for
// it. So a command can't stall the caller:
//
//   - foreground: wait up to `waitSeconds`; still running then, the answer
//     comes back anyway and the command keeps going;
//   - a server: as soon as the command's processes listen on a port, the
//     answer comes back ("started a server on port 5173");
//   - background: `waitSeconds: 0` answers right after the start.
//
// Measured on agent37-base (2026-12-25): an exec returns as soon as nothing
// holds its output open, so a detached command with its output in files lets
// it return in about 0.5 s. See guides/processes-hooks-and-sleep.md.
import { Agent37Error } from '../errors.js';
import { quote } from './shell.js';

/** Where jobs keep their files: `<id>.sh`, `.out`, `.err`, `.pid` and, once it ended, `.code`. */
export const DEFAULT_JOBS_DIR = '.cache/agent37-kit/jobs';

/** A job ID: letters, digits, dots, dashes and underscores (a UUID works). */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface RunJobOptions {
  /** Your ID for the job, used for its files and to ask about it later (a UUID works). */
  id: string;
  /** The shell command. It travels as base64, so its words never appear in a process's command line. */
  command: string;
  /** Absolute folder it starts in. */
  cwd: string;
  /** How long to wait for it to end: 0 starts it in the background. Default 60. */
  waitSeconds?: number;
  /** Hand back as soon as the command listens on a port, without waiting longer. Default true. */
  returnOnPort?: boolean;
  /** Bytes of each output stream to return; longer output comes back as its start and end. Default 20000. */
  maxOutput?: number;
  /** Also report these earlier jobs (finished, running or gone), in the same exec. */
  alsoReport?: string[];
  /** Folder for the job files, absolute or under home. Default `.cache/agent37-kit/jobs`. */
  dir?: string;
}

/** What a job is doing, as `runJobScript` or `jobStatusScript` reports it. */
export interface JobReport {
  id: string;
  /**
   * - `finished`: it ended; `exitCode` says how.
   * - `running`: it goes on in the background.
   * - `gone`: it stopped without an exit code (killed, or the instance booted fresh).
   */
  state: 'finished' | 'running' | 'gone';
  exitCode?: number;
  /** The process group the job runs in: `kill -- -<pid>` stops it and everything it started. */
  pid?: number;
  /** Why the answer came back while it runs: `waited` out the time, a `port` opened, or `background` from the start. */
  handedOff?: 'waited' | 'port' | 'background';
  /** Ports the job's processes listen on. */
  ports: number[];
  /** Its output so far: whole when short, otherwise its start and end joined by a "…" line. */
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  /** The files that hold all of it, absolute. */
  stdoutFile: string;
  stderrFile: string;
}

function checkId(id: string): void {
  if (typeof id !== 'string' || !JOB_ID.test(id)) {
    throw new Agent37Error('A job ID is letters, digits, dots, dashes and underscores', 'INVALID_ARGUMENT');
  }
}

function dirExpr(dir: string): string {
  if (dir.includes('..') || !/^[\w./-]+$/.test(dir)) throw new Agent37Error('dir must be absolute or a plain folder under home', 'INVALID_ARGUMENT');
  return dir.startsWith('/') ? quote(dir) : `"$HOME"/${quote(dir)}`;
}

// Shell helpers shared by both scripts. `part` prints a file whole as base64,
// or its start and end; `ports` lists the ports a process group listens on;
// `report` prints one job's line.
function helpers(dir: string, maxOutput: number): string {
  const half = Math.floor(maxOutput / 2);
  return `J=${dirExpr(dir)}; mkdir -p "$J" || exit 1
part() { s=$(wc -c < "$1" 2>/dev/null || echo 0); if [ "$s" -le ${maxOutput} ]; then base64 -w0 "$1" 2>/dev/null; else { head -c ${half} "$1"; printf '\\n…\\n'; tail -c ${half} "$1"; } | base64 -w0; fi; }
ports() { g=$1; ss -ltnpH 2>/dev/null | while read -r _ _ _ local _ users; do
  pid=$(printf '%s' "$users" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p'); [ -n "$pid" ] || continue
  s=$(cat "/proc/$pid/stat" 2>/dev/null) || continue; set -- \${s##*) }; [ "$3" = "$g" ] && printf '%s,' "\${local##*:}"
done; }
report() {
  O="$J/$1"; P=$(cat "$O.pid" 2>/dev/null); C=; state=gone
  if [ -e "$O.code" ]; then state=finished; C=$(cat "$O.code"); elif [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then state=running; fi
  pp=; [ "$state" = running ] && pp=$(ports "$P")
  printf 'job\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$state" "$C" "$P" "$2" "$pp" \\
    "$(wc -c < "$O.out" 2>/dev/null || echo 0)" "$(wc -c < "$O.err" 2>/dev/null || echo 0)" "$(part "$O.out")" "$(part "$O.err")" "$O.out" "$O.err"
}`;
}

/**
 * The shell that starts a job and waits for it as `options` say, printing one
 * `job` line for it (and for each of `alsoReport`). Parse with `parseJobReports`.
 * Old files go: finished jobs older than a day, and all but the 20 newest finished.
 */
export function runJobScript(options: RunJobOptions): string {
  const { id, command, cwd, waitSeconds = 60, returnOnPort = true, maxOutput = 20_000, alsoReport = [], dir = DEFAULT_JOBS_DIR } = options;
  checkId(id);
  alsoReport.forEach(checkId);
  if (typeof command !== 'string' || !command.trim()) throw new Agent37Error('Expected a command', 'INVALID_ARGUMENT');
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 3600) {
    throw new Agent37Error('waitSeconds must be an integer from 0 to 3600', 'INVALID_ARGUMENT');
  }
  const encoded = Buffer.from(`${command}\n`, 'utf8').toString('base64');
  return `${helpers(dir, maxOutput)}
for c in $(ls -t "$J"/*.code 2>/dev/null | tail -n +21); do rm -f "\${c%.code}".*; done
find "$J" -name '*.code' -mmin +1440 2>/dev/null | while read -r c; do rm -f "\${c%.code}".*; done
O="$J/${id}"
printf %s '${encoded}' | base64 -d > "$O.sh" || exit 1
cd ${quote(cwd)} || exit 1
D=; command -v setsid > /dev/null && D=setsid
# Its own process group, output in files, and its exit code written when it ends.
$D nohup sh -c 'sh "$0.sh"; c=$?; echo $c > "$0.code.new" && mv -f "$0.code.new" "$0.code"; rm -f "$0.sh"' "$O" > "$O.out" 2> "$O.err" < /dev/null &
P=$!; echo "$P" > "$O.pid"
why=background
if [ ${waitSeconds} -gt 0 ]; then
  why=waited; end=$(( $(date +%s) + ${waitSeconds} )); i=0
  while [ ! -e "$O.code" ] && [ "$(date +%s)" -lt "$end" ]; do
    sleep 0.2; i=$((i + 1))
    ${returnOnPort ? `[ $((i % 5)) -eq 0 ] && [ -n "$(ports "$P")" ] && { why=port; break; }` : ':'}
  done
fi
report ${quote(id)} "$why"
${alsoReport.map(other => `report ${quote(other)} ''`).join('\n')}
true`;
}

/** The shell that reports jobs started before, in one exec. Parse with `parseJobReports`. */
export function jobStatusScript(ids: string[], options: { maxOutput?: number; dir?: string } = {}): string {
  ids.forEach(checkId);
  return `${helpers(options.dir ?? DEFAULT_JOBS_DIR, options.maxOutput ?? 20_000)}
${ids.map(id => `report ${quote(id)} ''`).join('\n')}
true`;
}

const text = (b64: string | undefined) => Buffer.from(b64 ?? '', 'base64').toString('utf8');

/** Read the `job` lines of `runJobScript` or `jobStatusScript`, in order. */
export function parseJobReports(stdout: string): JobReport[] {
  const reports: JobReport[] = [];
  for (const line of stdout.split('\n')) {
    const f = line.split('\t');
    if (f[0] !== 'job' || f.length < 13) continue;
    const [, id, state, code, pid, why, ports, outBytes, errBytes, out, err, outFile, errFile] = f;
    const report: JobReport = {
      id: id!, state: state as JobReport['state'],
      ports: (ports ?? '').split(',').filter(Boolean).map(Number),
      stdout: text(out), stderr: text(err), stdoutBytes: Number(outBytes) || 0, stderrBytes: Number(errBytes) || 0,
      stdoutFile: outFile!, stderrFile: errFile!,
    };
    if (code !== '' && code !== undefined) report.exitCode = Number(code);
    if (pid) report.pid = Number(pid);
    if (state === 'running' && (why === 'waited' || why === 'port' || why === 'background')) report.handedOff = why;
    reports.push(report);
  }
  return reports;
}
