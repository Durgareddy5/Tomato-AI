import { describe, expect, it } from 'vitest';
import { validateChatRequest } from './chat.validator';

const base = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
const errorOf = (body: unknown) => {
  try {
    validateChatRequest(body);
  } catch (e) {
    return e as { message: string; param: string | null; status: number };
  }
  throw new Error('expected a validation error');
};

describe('validateChatRequest', () => {
  it('keeps only implemented fields and treats null as unset', () => {
    const req = validateChatRequest({
      ...base,
      temperature: null,
      store: true,
      metadata: {},
      foo: 1,
    });
    expect(req).toEqual(base);
  });

  it('points at the failing field with an OpenAI-style param path', () => {
    const e = errorOf({
      model: 'auto',
      messages: [{ role: 'user', content: 'a' }, { role: 'user' }],
    });
    expect(e.status).toBe(400);
    expect(e.param).toBe('messages[1].content');
  });

  it.each([
    [{ ...base, stream_options: { include_usage: true } }, 'stream_options'],
    [{ ...base, tool_choice: 'required' }, 'tool_choice'],
    [
      {
        ...base,
        tools: [{ type: 'function', function: { name: 'a' } }],
        tool_choice: { type: 'function', function: { name: 'b' } },
      },
      'tool_choice',
    ],
    [{ ...base, logit_bias: { '50256': -100 } }, 'logit_bias'],
    [{ ...base, functions: [] }, 'functions'],
    [{ ...base, modalities: ['text', 'audio'] }, 'modalities'],
    [{ ...base, temperature: 3 }, 'temperature'],
    [{ ...base, messages: [] }, 'messages'],
  ])('rejects %j (param %s)', (body, param) => {
    expect(errorOf(body).param).toBe(param);
  });

  it('accepts the full tool-calling conversation shape', () => {
    const req = validateChatRequest({
      model: 'auto',
      messages: [
        { role: 'developer', content: 'be terse' },
        { role: 'user', content: [{ type: 'text', text: 'refund TMT-1' }] },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: '{}' },
      ],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    });
    expect(req.messages).toHaveLength(4);
  });

  it('rejects an assistant message with neither content nor tool_calls', () => {
    expect(
      errorOf({ model: 'auto', messages: [{ role: 'assistant', content: null }] }).status,
    ).toBe(400);
  });

  it('rejects a non-object body', () => {
    expect(errorOf([1, 2]).status).toBe(400);
    expect(errorOf(undefined).status).toBe(400);
  });
});
