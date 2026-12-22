import type { ChatRequest } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from './estimate';

const req = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content }],
  ...extra,
});

describe('estimateTokens (o200k_base)', () => {
  it('counts message text plus the chat-format allowances, and the completion text', async () => {
    // "Say hello in five words." is 6 o200k tokens; + 3 per message + 3 reply priming.
    expect(await estimateTokens(req('Say hello in five words.'), 'Hello there, friend!')).toEqual({
      promptTokens: 12,
      cachedPromptTokens: 0,
      completionTokens: 5,
    });
  });

  it('counts text that looks like a special token as plain text instead of throwing', async () => {
    const e = await estimateTokens(req('a <|endoftext|> b'), '<|endoftext|>');
    expect(e.promptTokens).toBeGreaterThan(6);
    expect(e.completionTokens).toBeGreaterThan(1);
  });

  it('counts tool calls in the history, tool definitions and the response schema', async () => {
    const base = (await estimateTokens(req('hi'), '')).promptTokens;
    const withAll = await estimateTokens(
      {
        model: 'auto',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'get_order', arguments: '{"order_id":"TMT-1042"}' },
              },
            ],
          },
        ],
        tools: [
          { type: 'function', function: { name: 'get_order', parameters: { type: 'object' } } },
        ],
        response_format: { type: 'json_object' },
      },
      '',
    );
    expect(withAll.promptTokens).toBeGreaterThan(base + 15);
  });

  it('an empty completion costs no completion tokens', async () => {
    expect((await estimateTokens(req('hi'), '')).completionTokens).toBe(0);
  });
});
