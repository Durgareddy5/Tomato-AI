import type { ChatRequest, FunctionTool } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { INPUT_ALLOWANCE, inputTokenUpperBound } from './input-bound';

// The exact requests scripts/smoke-providers.ts sent when the fixtures in
// packages/providers/src/__fixtures__ were recorded, and the prompt_tokens
// each provider reported for them.
const tools: FunctionTool[] = [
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
const hello: ChatRequest = {
  model: 'x',
  messages: [{ role: 'user', content: 'Say hello in five words.' }],
};
const toolTurn: ChatRequest = {
  model: 'x',
  messages: [{ role: 'user', content: 'What is the status of order TMT-1042?' }],
  tools,
};

describe('inputTokenUpperBound', () => {
  it.each([
    ['groq-gpt-oss-20b.text.sse', hello, 81],
    ['groq-gpt-oss-20b.tools.sse', toolTurn, 132],
    ['groq-qwen3.8-27b.text.sse', hello, 22],
    ['gemini-3.1-flash-lite.text.sse', hello, 11],
    ['gemini-3.1-flash-lite.tools.sse', toolTurn, 62],
  ])('is not below the real prompt_tokens of %s', (_fixture, request, promptTokens) => {
    expect(inputTokenUpperBound(request)).toBeGreaterThanOrEqual(promptTokens);
  });

  it('needs the per-request allowance: gpt-oss counted more tokens than we sent bytes', () => {
    const bytes = Buffer.byteLength(JSON.stringify(hello.messages));
    expect(bytes).toBe(54);
    expect(bytes + INPUT_ALLOWANCE.perMessageTokens).toBeLessThan(81);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const ascii = { model: 'x', messages: [{ role: 'user', content: 'aaaa' }] } as ChatRequest;
    const hindi = { model: 'x', messages: [{ role: 'user', content: 'नमस्ते' }] } as ChatRequest;
    // 'नमस्ते' is 6 characters and 18 bytes.
    expect(inputTokenUpperBound(hindi) - inputTokenUpperBound(ascii)).toBe(18 - 4);
  });

  it('counts tools, a named tool_choice and the response schema', () => {
    const base = inputTokenUpperBound(hello);
    const withAll: ChatRequest = {
      ...hello,
      tools,
      tool_choice: { type: 'function', function: { name: 'get_order_details' } },
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'r', schema: { type: 'object' } },
      },
    };
    const extra =
      Buffer.byteLength(JSON.stringify(withAll.tools)) +
      Buffer.byteLength(JSON.stringify(withAll.tool_choice)) +
      Buffer.byteLength(JSON.stringify(withAll.response_format));
    expect(inputTokenUpperBound(withAll)).toBe(base + extra);
  });

  it('adds the per-message allowance for every message', () => {
    const two: ChatRequest = {
      ...hello,
      messages: [...hello.messages, { role: 'assistant', content: 'Hi' }],
    };
    const added = Buffer.byteLength(JSON.stringify(two.messages)) - 54;
    expect(inputTokenUpperBound(two) - inputTokenUpperBound(hello)).toBe(
      added + INPUT_ALLOWANCE.perMessageTokens,
    );
  });
});
