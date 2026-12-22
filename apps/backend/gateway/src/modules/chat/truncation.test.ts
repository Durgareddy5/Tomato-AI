import type { ChatCompletionChunk, ChatRequest } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { detectTruncation, StreamRecorder } from './truncation';

const req = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});
const chunk = (delta: ChatCompletionChunk['choices'][0]['delta']): ChatCompletionChunk => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  choices: [{ index: 0, delta, logprobs: null, finish_reason: null }],
});

describe('detectTruncation', () => {
  it('nothing was cut unless the finish reason is length', () => {
    expect(detectTruncation('stop', req(), ['{"a"'])).toBeUndefined();
    expect(detectTruncation('tool_calls', req(), [])).toBeUndefined();
    expect(detectTruncation(null, req(), [])).toBeUndefined();
  });

  it('names what was cut: tool-call JSON first, then a JSON answer, else text', () => {
    expect(detectTruncation('length', req(), ['{"order_id": "TMT'])).toBe('tool_call_arguments');
    const json = req({ response_format: { type: 'json_object' } });
    expect(detectTruncation('length', json, [])).toBe('json_output');
    expect(detectTruncation('length', json, ['{}'])).toBe('json_output'); // the tool call is whole
    expect(detectTruncation('length', req(), [])).toBe('text');
  });
});

describe('StreamRecorder', () => {
  it('joins text and each tool call’s arguments across chunks', () => {
    const r = new StreamRecorder();
    r.record(chunk({ role: 'assistant', content: '' }));
    r.record(chunk({ content: 'Hel' }));
    r.record(chunk({ content: 'lo' }));
    r.record(
      chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"x":' } }] }),
    );
    r.record(
      chunk({ tool_calls: [{ index: 1, id: 'b', function: { name: 'g', arguments: '{}' } }] }),
    );
    r.record(chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }));
    expect(r.toolArguments()).toEqual(['{"x":1}', '{}']);
    expect(r.text()).toBe('Hellof{"x":g{}1}');
  });
});
