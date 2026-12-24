// Mastra's own workspace tools on an Agent37 instance, nothing custom.
//   node examples/mastra-workspace.ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { Agent37Sandbox } from '../dist/mastra/index.js';
import { model, safety } from './shared.ts';

const sandbox = new Agent37Sandbox({ ...safety, idleTimeoutSeconds: 300 });
// The filesystem runs on the same instance, so file tools and commands see the same files.
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

const agent = new Agent({
  id: 'coder',
  name: 'Coder',
  instructions: 'You write and run small programs. Use the workspace tools. Run a file only after the step that changed it. Reply in one sentence when done.',
  model,
  workspace,
});

try {
  const result = await agent.generate(
    'Write fizzbuzz.py that prints FizzBuzz from 1 to 15, run it, then edit it to go to 20 and run it again.',
    { maxSteps: 20 },
  );
  console.log(result.text);
  for (const step of result.steps) for (const call of step.toolCalls) console.log('tool:', call.payload.toolName);
  console.log((await sandbox.executeCommand('python3 fizzbuzz.py | tail -n 3')).stdout);
} finally {
  if (!process.env.KEEP) await workspace.destroy(); // deletes the instance
}
