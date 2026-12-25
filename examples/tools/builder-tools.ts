// An example tool set for an app-builder agent, built on Agent37Instance.
// It is one way to do it, not part of the library: copy it and change the
// names, wording and rules to fit your product.
//
//   shell         run a command in the project folder and wait for it
//   start_server  start a server that keeps running, and wait until its port answers
//   edit_file     change pieces of a file without resending the rest
//   write_file    create a file, or replace all of it
//   open_preview  show a server to the user; the model only sees a masked link
//
// The rules this example chooses:
// - Every path stays inside one project folder.
// - A server is a process named `server-<port>`, restarted after a reboot.
// - Only those servers get preview links, so a model can't open a link to
//   anything else the image runs (a terminal, a file browser, a dashboard).
// - Changes to one file wait in line: Mastra runs tool calls in parallel, and
//   two edits of one file at once would undo each other.
// - File content never goes through `shell`, where quotes and $ signs break commands.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Agent37Error, Agent37Instance, isPreviewPort } from '../../dist/index.js';
import { quote } from '../../dist/scripts.js';

export interface BuilderToolsOptions {
  /** Absolute project folder. Paths outside it are refused. Default: the instance's working directory. */
  folder?: string;
  /** Receives the real link; send it to your UI. The model only sees it masked. */
  onPreview?: (preview: { url: string; port: number; path: string }) => void | Promise<void>;
  /** Characters of command output kept for the model; the middle of longer output is cut. Default 20000. */
  maxOutput?: number;
}

const serverName = (port: number) => `server-${port}`;

export function builderTools(instance: Agent37Instance, options: BuilderToolsOptions = {}) {
  const folder = posix.resolve(options.folder ?? instance.workingDirectory); // no trailing slash
  const maxOutput = options.maxOutput ?? 20_000;

  const inProject = (path: string) => {
    const full = posix.resolve(folder, path);
    if (full !== folder && !full.startsWith(folder + '/')) {
      throw new Error(`"${path}" is outside the project folder. Use a path like "index.html" or "src/app.js".`);
    }
    return full;
  };
  const clip = (text: string) => {
    if (text.length <= maxOutput) return text;
    const half = Math.floor(maxOutput / 2);
    return `${text.slice(0, half)}\n… [${text.length - maxOutput} characters cut] …\n${text.slice(-half)}`;
  };
  const queues = new Map<string, Promise<unknown>>();
  const queueByFile = <T>(path: string, change: () => Promise<T>): Promise<T> => {
    const file = inProject(path);
    const mine = (queues.get(file) ?? Promise.resolve()).then(change, change); // next goes even if this fails
    queues.set(file, mine);
    const leave = () => { if (queues.get(file) === mine) queues.delete(file); };
    mine.then(leave, leave);
    return mine;
  };
  const appPort = z.number().int().min(1024).max(65535).refine(isPreviewPort, 'This port is reserved; use another, e.g. 5173');

  // The limits stay out of the description: the tool handles them, and says what to do only when
  // one is hit (DECISIONS.md, "Limits live in the tools"). Output goes to files on the instance;
  // the model gets it whole when it is short, and its start, its end and the file's path when not.
  const half = Math.floor(maxOutput / 2);
  const shell = createTool({
    id: 'shell',
    description:
      'Run a shell command in the project folder on the project\'s Linux computer and wait for it to finish. ' +
      'Use it to look around and read files ("ls -la", "cat index.html", "rg -n title"), install packages and run builds. ' +
      'Change files with edit_file and write_file, not with this tool. Nobody can answer a question a command asks, ' +
      'so pass every choice as an option. For a server, use start_server.',
    inputSchema: z.object({ command: z.string().min(1).describe('The shell command. Each call starts in the project folder') }),
    execute: async ({ command }) => {
      const id = randomUUID();
      const script = `${command}\n`;
      // A command too big to travel inside one exec (1 MB, measured as sent: quoted, then
      // JSON-escaped) goes up as a file first, staged in the project folder under a hidden name.
      const quoted = quote(script);
      const inline = Buffer.byteLength(JSON.stringify(quoted)) < 600_000;
      const staged = `${folder}/.agent37-${id}.sh`;
      if (!inline) await instance.writeFile(staged, script);
      const report = [
        `O="$HOME/.cache/agent37-kit/out/${id}"; mkdir -p "\${O%/*}"`,
        // Saved output doesn't pile up: older than a day goes, and at most the 20 newest stay.
        'find "${O%/*}" -type f -mmin +1440 -delete 2>/dev/null; ls -t "${O%/*}" | tail -n +21 | sed "s|^|${O%/*}/|" | xargs -r rm -f',
        inline ? `printf '%s' ${quoted} > "$O.sh"` : `mv -f -- ${quote(staged)} "$O.sh"`,
        // Bounded, so a command that never ends (a dev server started here) can't hold the turn.
        'timeout -k 5 600 sh "$O.sh" > "$O.out" 2> "$O.err" < /dev/null; C=$?; rm -f "$O.sh"',
        `part() { if [ "$2" -le ${maxOutput} ]; then base64 -w0 "$1"; else { head -c ${half} "$1"; printf '\\n…\\n'; tail -c ${half} "$1"; } | base64 -w0; fi; }`,
        'S1=$(wc -c < "$O.out"); S2=$(wc -c < "$O.err")',
        `printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$C" "$S1" "$S2" "$(part "$O.out" $S1)" "$(part "$O.err" $S2)"`,
        `[ "$S1" -le ${maxOutput} ] && rm -f "$O.out"; [ "$S2" -le ${maxOutput} ] && rm -f "$O.err"; true`,
      ].join('\n');
      const out = await instance.exec(report, { cwd: folder });
      const [code = '', size1 = '0', size2 = '0', b1 = '', b2 = ''] = out.stdout.trim().split('\t');
      // No report line: the wrapper itself was stopped (killed, out of memory). Never call that a success.
      if (!/^\d+$/.test(code)) {
        return { exitCode: out.exit_code || 1, stdout: '', stderr: clip(out.stderr), note: 'The command was stopped before it finished; its output is lost.' };
      }
      const text = (b64: string) => Buffer.from(b64, 'base64').toString('utf8');
      const saved = [[Number(size1), 'out'], [Number(size2), 'err']]
        .filter(([size]) => (size as number) > maxOutput)
        .map(([size, kind]) => `~/.cache/agent37-kit/out/${id}.${kind} (${size} bytes)`);
      const exitCode = Number(code);
      const notes = [
        ...(exitCode === 124 ? ['Stopped after 10 minutes. Use start_server for anything that keeps running.'] : []),
        ...(saved.length ? [`The output was long; the middle is left out here. All of it is in ${saved.join(' and ')}: read parts with sed -n or rg.`] : []),
      ];
      return { exitCode, stdout: text(b1), stderr: text(b2) || clip(out.stderr), ...(notes.length && { note: notes.join(' ') }) };
    },
  });

  const startServer = createTool({
    id: 'start_server',
    description:
      'Start a server that keeps running, in the project folder, and wait until its port answers (up to a minute). ' +
      'It replaces the server you started on that port before, and starts again by itself after the computer restarts. ' +
      'It must listen on 0.0.0.0, not localhost.',
    inputSchema: z.object({
      command: z.string().min(1).describe('The command, e.g. "cd shop && npm run dev"'),
      port: appPort.describe('The port it listens on, e.g. 5173'),
    }),
    execute: async ({ command, port }) => {
      const output = await instance.startProcess(serverName(port), command, { cwd: folder, port, restartOnBoot: true });
      return { running: true, port, output: clip(output) };
    },
  });

  const editFile = createTool({
    id: 'edit_file',
    description:
      'Change one or more pieces of an existing text file. Each edit finds its old_text and puts new_text in its place; ' +
      'the rest of the file stays the same. Put all changes to one file in a single call. If any edit fails, none are saved.',
    inputSchema: z.object({
      path: z.string().describe('Path inside the project, like "index.html" or "src/app.js"'),
      edits: z.array(z.object({
        old_text: z.string().min(1).describe(
          'The exact text to replace, copied from the file, including spaces and line breaks. Must appear exactly once'),
        new_text: z.string().describe('The text to put in its place. Empty deletes old_text'),
      })).min(1).describe('The changes. Each is matched against the file as it was before this call; they must not overlap'),
    }),
    execute: ({ path, edits }) => queueByFile(path, async () => {
      await instance.editFile(inProject(path), edits.map(e => ({ oldText: e.old_text, newText: e.new_text })));
      return { path, edited: true, changes: edits.length };
    }),
  });

  const writeFile = createTool({
    id: 'write_file',
    description: 'Create a file, or replace a whole file, with the given content. Creates folders as needed. For a small change, use edit_file.',
    inputSchema: z.object({
      path: z.string().describe('Path inside the project, like "index.html" or "src/app.js"'),
      content: z.string().describe('The complete new content of the file'),
    }),
    execute: ({ path, content }) => queueByFile(path, async () => {
      await instance.writeFile(inProject(path), content);
      return { path, written: true, bytes: Buffer.byteLength(content, 'utf8') };
    }),
  });

  const openPreview = createTool({
    id: 'open_preview',
    description:
      'Show the user a server you started with start_server, in their preview. Use it after building a new page or app, ' +
      'or when the user asks to see one. You do not need it after edits: a dev server updates the page itself. ' +
      'It does not show you the page.',
    inputSchema: z.object({
      port: appPort.describe('The port of the server, e.g. 5173'),
      // Not "//host/…": that is another site, which the preview would then frame.
      path: z.string().regex(/^\/(?![/\\])[^\s]*$/, 'Start with one "/", like "/about"').default('/')
        .describe('Address on the app, like "/" or "/about"'),
    }),
    execute: async ({ port, path }) => {
      // Only servers this tool set started; this also starts one again if it stopped.
      await instance.ensureProcess(serverName(port)).catch((error: unknown) => {
        // Say it in this tool's words when nothing was started; otherwise pass on why the server is down.
        if (error instanceof Agent37Error && error.code === 'NOT_FOUND') {
          throw new Error(`Nothing was started on port ${port} with start_server, so it can't be previewed.`);
        }
        throw error;
      });
      const link = await instance.url(port, { ttlSeconds: 8 * 60 * 60 });
      const url = new URL(path, link.url);
      if (url.origin !== new URL(link.url).origin) throw new Error('The address must be a path on the app, like "/about".');
      await options.onPreview?.({ url: url.toString(), port, path });
      return { opened: link.maskedUrl.replace(/\/$/, '') + path };
    },
  });

  return { shell, start_server: startServer, edit_file: editFile, write_file: writeFile, open_preview: openPreview };
}
