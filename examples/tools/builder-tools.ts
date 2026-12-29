// An example tool set for an app-builder agent, built on Agent37Instance.
// It is one way to do it, not part of the library: copy it and change the
// names, wording and rules to fit your product.
//
//   shell         run a command in the project folder and wait for it
//   start_server  start a server that keeps running, and wait until its port answers
//   edit_file     change one piece of a file without resending the rest
//   write_file    create a file, or replace all of it
//   open_preview  show a server to the user; the model only sees a masked link
//
// The rules this example chooses:
// - Every path stays inside one project folder.
// - A server is a process named `server-<port>`, restarted after a reboot.
// - Only those servers get preview links, so a model can't open a link to
//   anything else the image runs (a terminal, a file browser, a dashboard).
// - Changes to one file wait in line: Mastra runs tool calls in parallel, and
//   two edits of one file at once would undo each other. Commands wait for the
//   changes sent before them, so a check never reads the files from before an edit.
// - File content never goes through `shell`, where quotes and $ signs break commands.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Agent37Error, Agent37Instance, isPreviewPort } from '../../dist/index.js';
import { parseJobReports, quote, runJobScript } from '../../dist/scripts.js';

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
  // Resolves when the file changes sent before now are done, whether they worked or not. A command
  // sent together with edits (`edit_file`, `edit_file`, `npx tsc`) would otherwise read the old files.
  const earlierChanges = () => Promise.allSettled([...queues.values()]);
  const appPort = z.number().int().min(1024).max(65535).refine(isPreviewPort, 'This port is reserved; use another, e.g. 5173');

  // The limits stay out of the description: the tool handles them, and says what to do only when
  // one is hit (DECISIONS.md, "Limits live in the tools"). Every command runs as a job
  // (src/client/jobs.ts): detached, with its output in files on the instance. The model gets the
  // output whole when it is short, and its start, its end and the file's path when not. A command
  // still running after a minute goes on in the background and the answer says so, so nothing
  // stalls the turn. An open port doesn't end the wait: in `npm run dev & sleep 3; curl …` the
  // model needs the curl's output. Jobs left in the background are reported, once they end, with
  // the next command's answer.
  const background = new Set<string>();
  const shell = createTool({
    id: 'shell',
    description:
      'Run a shell command in the project folder on the project\'s Linux computer. ' +
      'Use it to look around and read files ("ls -la", "cat index.html", "rg -n title"), install packages and run builds. ' +
      'Change files with edit_file and write_file, not with this tool. Nobody can answer a question a command asks, ' +
      'so pass every choice as an option. Start a command that never ends (a watcher) with background: true; one still ' +
      'running after a minute goes on in the background anyway, and the answer says how to read its output or stop it. ' +
      'For a server the user should see in the preview, use start_server.',
    inputSchema: z.object({
      command: z.string().min(1).describe('The shell command. Each call starts in the project folder'),
      background: z.boolean().optional().describe('Start it and answer right away, without waiting for it to end'),
    }),
    execute: async ({ command, background: inBackground }) => {
      await earlierChanges();
      const id = randomUUID();
      // The command travels as base64, so its words never appear in a process's command line:
      // `pkill -f vite` would otherwise match the command running it and kill it too. (Base64
      // hides nothing from a reader; secrets still don't belong in commands.) A command too big
      // for one exec (1 MB) goes up as a file first, staged in the project folder under a hidden name.
      let script = command;
      if (Buffer.byteLength(command) * 4 / 3 >= 600_000) {
        const staged = `${folder}/.agent37-${id}.sh`;
        await instance.writeFile(staged, `${command}\n`);
        script = `sh ${quote(staged)}; c=$?; rm -f ${quote(staged)}; exit $c`;
      }
      const out = await instance.exec(runJobScript({
        id, command: script, cwd: folder, waitSeconds: inBackground ? 0 : 60, maxOutput, alsoReport: [...background],
      }), { cwd: '/' });
      const [job, ...others] = parseJobReports(out.stdout);
      // No report: the exec itself failed before the job started. Never call that a success.
      if (!job) return { exitCode: out.exit_code || 1, stdout: '', stderr: clip(out.stderr), note: 'The command could not be started.' };
      const notes: string[] = [];
      const files = job.stdoutFile.replace(/^(\/home\/[^/]+|\/root)\//, '~/');
      const errors = files.replace(/\.out$/, '.err');
      const listens = job.ports.length ? ` (it listens on port ${job.ports.join(', ')})` : '';
      const stop = job.pid ? ` Stop it with: kill -- -${job.pid}` : '';
      if (job.leftRunning) {
        // `npm run dev & sleep 3; curl …`: the command ended, the server it started didn't.
        notes.push(`The command ended, but something it started still runs in the background${listens}. ` +
          `Its output goes to ${files} and its errors to ${errors}.${stop}`);
      }
      if (job.state === 'running') {
        background.add(id);
        const why = job.handedOff === 'background' ? 'It' : `It was still running after a minute${listens}, so it`;
        notes.push(`${why} goes on in the background (job ${id}). ` +
          `Its output so far is above; all of it goes to ${files} and its errors to ${errors}.` +
          (job.handedOff === 'background' ? '' : ' Next time, start a command that keeps running with background: true.') + stop);
      } else if (job.state === 'gone') {
        notes.push('The command was stopped before it finished; its output so far is above.');
      } else if (job.stdoutBytes > maxOutput || job.stderrBytes > maxOutput) {
        notes.push(`The output was long; the middle is left out here. All of it is in ${files} (${job.stdoutBytes} bytes) ` +
          `and ${files.replace(/\.out$/, '.err')} (${job.stderrBytes} bytes): read parts with sed -n or rg.`);
      }
      for (const other of others) {
        if (other.state === 'running') continue;
        background.delete(other.id);
        notes.push(other.state === 'finished'
          ? `Background job ${other.id} finished with exit code ${other.exitCode}.`
          : `Background job ${other.id} stopped without an exit code.`);
      }
      return {
        exitCode: job.state === 'finished' ? job.exitCode! : null,
        stdout: job.stdout, stderr: job.stderr || clip(out.stderr),
        ...(notes.length && { note: notes.join(' ') }),
      };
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
      await earlierChanges();
      const output = await instance.startProcess(serverName(port), command, { cwd: folder, port, restartOnBoot: true });
      return { running: true, port, output: clip(output) };
    },
  });

  // One change per call, though instance.editFile takes a list: a small model often breaks the JSON
  // of a nested list of code (DECISIONS.md, "The example edit tool makes one change per call").
  const editFile = createTool({
    id: 'edit_file',
    description:
      'Change one piece of an existing text file: finds old_text and puts new_text in its place; the rest of the file stays ' +
      'the same. For several changes, to one file or to many, send several calls at once. Changes to one file are made in ' +
      'the order you send them.',
    inputSchema: z.object({
      path: z.string().describe('Path inside the project, like "index.html" or "src/app.js"'),
      old_text: z.string().min(1).describe(
        'The exact text to replace, copied from the file, including spaces and line breaks. Must appear exactly once'),
      new_text: z.string().describe('The text to put in its place. Empty deletes old_text'),
    }),
    execute: ({ path, old_text, new_text }) => queueByFile(path, async () => {
      await instance.editFile(inProject(path), [{ oldText: old_text, newText: new_text }]);
      return { path, edited: true };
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
      // "created" where the model meant to change a file tells it the path was wrong.
      const result = await instance.writeFile(inProject(path), content);
      return { path, result, bytes: Buffer.byteLength(content, 'utf8') };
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
