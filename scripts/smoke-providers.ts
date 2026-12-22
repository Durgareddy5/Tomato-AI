/**
 * Live smoke test against the real providers (uses keys from .env).
 *   pnpm smoke:providers
 * Not part of CI: free-tier quotas are small and providers are flaky.
 */
import {
  InMemoryThoughtSignatureStore,
  ProviderRegistry,
  type CallContext,
  type ChatRequest,
} from '@tomato/providers';

const registry = new ProviderRegistry({
  groqApiKey: process.env.GROQ_API_KEY,
  geminiApiKey: process.env.GEMINI_API_KEY,
  signatureStore: new InMemoryThoughtSignatureStore(),
});

const ctx = (): CallContext => ({
  signal: AbortSignal.timeout(60_000),
  teamId: 'smoke',
  requestId: 'req_smoke',
  completionId: 'chatcmpl-smoke',
  created: Math.floor(Date.now() / 1000),
});

const tools: ChatRequest['tools'] = [
  {
    type: 'function',
    function: {
      name: 'get_order_details',
      description: 'Look up an order',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
];

async function run(modelId: string) {
  const model = registry.catalog.get(modelId);
  const adapter = model && registry.get(model.provider);
  if (!model || !adapter) return console.log(`skip ${modelId} (provider not configured)`);

  const t0 = performance.now();
  const stream = await adapter.stream(
    model,
    { model: modelId, messages: [{ role: 'user', content: 'Say hello in five words.' }] },
    ctx(),
  );
  let text = '';
  let ttft = 0;
  for await (const chunk of stream) {
    if (!ttft && chunk.choices[0]?.delta.content) ttft = performance.now() - t0;
    text += chunk.choices[0]?.delta.content ?? '';
  }
  console.log(
    `${modelId} stream: ttft=${ttft.toFixed(0)}ms total=${(performance.now() - t0).toFixed(0)}ms`,
    JSON.stringify(text.trim()),
    stream.usage,
  );

  // Tool round trip: call -> tool result -> final answer.
  const first: ChatRequest = {
    model: modelId,
    messages: [{ role: 'user', content: 'What is the status of order TMT-1042?' }],
    tools,
  };
  const { completion } = await adapter.complete(model, first, ctx());
  const call = completion.choices[0]?.message.tool_calls?.[0];
  console.log(`${modelId} tool call:`, completion.choices[0]?.finish_reason, call?.function);
  if (!call) return;
  const second: ChatRequest = {
    ...first,
    messages: [
      ...first.messages,
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: '{"status":"delivered","amount_inr":1499}' },
    ],
  };
  const answer = await adapter.complete(model, second, ctx());
  console.log(
    `${modelId} after tool:`,
    JSON.stringify(answer.completion.choices[0]?.message.content),
  );
}

const models = process.argv.slice(2);
for (const id of models.length ? models : ['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']) {
  try {
    await run(id);
  } catch (error) {
    console.error(`${id} FAILED:`, error);
  }
}
await registry.close();
