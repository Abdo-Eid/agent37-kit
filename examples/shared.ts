// One key for everything: Agent37's LLM router is OpenAI-compatible, and
// Mastra takes an OpenAI-compatible endpoint as a model config, with no extra
// package. `providerId` + `modelId` because the model name itself has a slash.
export const model = {
  providerId: 'agent37',
  modelId: process.env.MODEL ?? 'anthropic/claude-haiku-5.5',
  url: 'https://api.agent37.com/llm/v1',
  apiKey: process.env.AGENT37_API_KEY,
};

if (!process.env.AGENT37_API_KEY) {
  console.error('Set AGENT37_API_KEY first.');
  process.exit(1);
}

/**
 * Tags every instance the examples create. If an example crashes before it
 * deletes its instance, the instance falls asleep after 5 idle minutes and
 * Agent37 deletes it after an hour asleep.
 */
export const safety = { metadata: { purpose: 'agent37-kit-example' }, autoDeleteSeconds: 3600 };
