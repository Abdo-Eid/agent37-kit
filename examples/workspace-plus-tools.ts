// A Mastra workspace for commands and files, plus two tools of your own for
// what Mastra's sandbox contract doesn't cover here: a server that keeps
// running, and a private preview link. Both use `sandbox.instance`.
//   node examples/workspace-plus-tools.ts
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { Workspace } from '@mastra/core/workspace';
import { z } from 'zod';
import { Agent37Sandbox } from '../dist/mastra/index.js';
import { model, safety } from './shared.ts';

const sandbox = new Agent37Sandbox({ ...safety, idleTimeoutSeconds: 300 });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
const port = z.number().int().min(1024).max(65535);

const serve = createTool({
  id: 'serve',
  description: 'Start a web server that keeps running and wait until it answers. It must listen on 0.0.0.0.',
  inputSchema: z.object({ command: z.string(), port }),
  execute: async ({ command, port }) => ({
    output: await sandbox.instance.startProcess(`web-${port}`, command, { port, restartOnBoot: true }),
  }),
});

const preview = createTool({
  id: 'preview',
  description: 'Show the user a server started with serve.',
  inputSchema: z.object({ port }),
  execute: async ({ port }) => {
    await sandbox.instance.ensureProcess(`web-${port}`); // only servers started with serve
    const link = await sandbox.instance.url(port);
    console.log('preview ready (keep this link private):', link.url);
    return { opened: link.maskedUrl };
  },
});

const agent = new Agent({
  id: 'builder',
  name: 'Builder',
  instructions:
    'You build small websites. Use the workspace tools for files and commands, serve to start a server and preview ' +
    'to show it. Servers must listen on 0.0.0.0. Reply in one sentence when done.',
  model,
  workspace,
  tools: { serve, preview },
});

try {
  const result = await agent.generate(
    'Make index.html with a heading "Hello from Agent37", serve the folder with ' +
    '"python3 -m http.server 8000 --bind 0.0.0.0" and show the preview. Then list the folder.',
    { maxSteps: 20 },
  );
  console.log(result.text);
  for (const step of result.steps) for (const call of step.toolCalls) console.log('tool:', call.payload.toolName);
} finally {
  if (!process.env.KEEP) await workspace.destroy(); // deletes the instance
}
