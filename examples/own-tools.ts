// Your own tools on Agent37Instance, no Mastra workspace. The tools are the
// example set in tools/builder-tools.ts; write your own the same way.
//   node examples/own-tools.ts
import { Agent } from '@mastra/core/agent';
import { Agent37Instance } from '../dist/index.js';
import { builderTools } from './tools/builder-tools.ts';
import { model, safety } from './shared.ts';

const instance = await Agent37Instance.create({ ...safety, workingDirectory: '/home/node/project' }); // makes the folder
// In an app, save this ID with the project and reconnect with new Agent37Instance({ id }).
console.log('instance', await instance.id());

const agent = new Agent({
  id: 'builder',
  name: 'Builder',
  instructions:
    'You build small websites on a Linux computer. Check what exists with the shell tool, create files with write_file, ' +
    'change them with edit_file, start servers with start_server, and show them with open_preview. ' +
    'Servers must listen on 0.0.0.0. Reply in one sentence when done.',
  model,
  tools: builderTools(instance, {
    // The real link goes to your UI; the model only ever sees it masked.
    onPreview: ({ url }) => console.log('preview ready (keep this link private):', url),
  }),
});

try {
  const result = await agent.generate(
    'Make index.html with a heading "Hello from Agent37" and a button that counts clicks. ' +
    'Serve the folder with "python3 -m http.server 8000 --bind 0.0.0.0" and open the preview. ' +
    'Then change the heading to "Hello again" and check with the shell that the file changed.',
    { maxSteps: 20 },
  );
  console.log(result.text);
  for (const step of result.steps) for (const call of step.toolCalls) console.log('tool:', call.payload.toolName);
} finally {
  if (!process.env.KEEP) await instance.delete();
}
