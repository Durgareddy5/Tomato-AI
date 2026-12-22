import { describe, expect, it } from 'vitest';
import { SSE_DONE, SseParser } from '../sse/sse-parser';
import { fixture } from '../test-support/fixtures';
import type { ChatCompletionChunk } from '../types';
import {
  StreamNormalizer,
  normalizeCompletion,
  normalizeFinishReason,
  normalizeUsage,
  type NormalizeOptions,
} from './normalize';

const opts = (provider: 'groq' | 'gemini', sigs?: Map<string, string>): NormalizeOptions => ({
  id: 'chatcmpl-test',
  created: 1,
  model: 'm',
  provider,
  onThoughtSignature: (id, sig) => sigs?.set(id, sig),
});

function runStream(name: string, options: NormalizeOptions) {
  const parser = new SseParser();
  const n = new StreamNormalizer(options);
  const chunks: ChatCompletionChunk[] = [];
  for (const data of [...parser.push(fixture(name)), ...parser.end()]) {
    if (data !== SSE_DONE) chunks.push(...n.push(JSON.parse(data)));
  }
  return { n, chunks };
}

const text = (chunks: ChatCompletionChunk[]) =>
  chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');

/** Fields that exist only in provider dialects must never reach a client. */
const VENDOR_FIELDS = /"(reasoning|channel|x_groq|extra_content|thought_signature|queue_time)"/;

describe('StreamNormalizer on recorded Groq streams', () => {
  it('drops reasoning, sends role once, keeps usage with reasoning as a subset', () => {
    const { n, chunks } = runStream('groq-gpt-oss-20b.text.sse', opts('groq'));
    expect(JSON.stringify(chunks)).not.toMatch(VENDOR_FIELDS);
    expect(chunks.filter((c) => c.choices[0]?.delta.role).length).toBe(1);
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    expect(text(chunks).length).toBeGreaterThan(0);
    expect(n.finishReason).toBe('stop');
    expect(n.usage).toEqual({
      prompt_tokens: 81,
      completion_tokens: 42,
      total_tokens: 123,
      completion_tokens_details: { reasoning_tokens: 27 },
    });
    expect(chunks.every((c) => c.id === 'chatcmpl-test' && c.model === 'm')).toBe(true);
  });

  it('passes a tool call through with its index', () => {
    const { n, chunks } = runStream('groq-gpt-oss-20b.tools.sse', opts('groq'));
    const calls = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      index: 0,
      type: 'function',
      function: { name: 'get_order_details', arguments: '{"order_id":"TMT-1042"}' },
    });
    expect(n.finishReason).toBe('tool_calls');
  });
});

describe('StreamNormalizer on recorded Gemini streams', () => {
  it('sends role once, strips signatures, takes the last cumulative usage', () => {
    const { n, chunks } = runStream('gemini-3.1-flash-lite.text.sse', opts('gemini'));
    expect(JSON.stringify(chunks)).not.toMatch(VENDOR_FIELDS);
    expect(chunks.filter((c) => c.choices[0]?.delta.role).length).toBe(1);
    expect(text(chunks)).toBe('Your refund is being processed.');
    expect(n.finishReason).toBe('stop');
    expect(n.usage?.total_tokens).toBe(17);
  });

  it('adds the missing index, fixes finish_reason to tool_calls, captures the signature', () => {
    const sigs = new Map<string, string>();
    const { n, chunks } = runStream('gemini-3.1-flash-lite.tools.sse', opts('gemini', sigs));
    expect(JSON.stringify(chunks)).not.toMatch(VENDOR_FIELDS);
    const calls = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    expect(calls[0]?.index).toBe(0);
    expect(calls[0]?.function?.name).toBe('get_order_details');
    expect(n.finishReason).toBe('tool_calls'); // Gemini sent "stop"
    expect(sigs.get(calls[0]?.id ?? '')).toMatch(/^ErYB/);
  });
});

describe('normalizeCompletion (non-streaming)', () => {
  it('Gemini tool call: signature captured and stripped, content null', () => {
    const sigs = new Map<string, string>();
    const out = normalizeCompletion(
      JSON.parse(fixture('gemini-3.1-flash-lite.tools.json')),
      opts('gemini', sigs),
    );
    expect(JSON.stringify(out)).not.toMatch(VENDOR_FIELDS);
    const choice = out.choices[0];
    expect(choice?.finish_reason).toBe('tool_calls');
    expect(choice?.message.content).toBeNull();
    expect(choice?.message.tool_calls?.[0]?.id).toBe('call_10582780927804128308');
    expect(sigs.has('call_10582780927804128308')).toBe(true);
  });

  it('Groq: reasoning removed, usage normalized', () => {
    const out = normalizeCompletion(
      JSON.parse(fixture('groq-gpt-oss-20b.tools.json')),
      opts('groq'),
    );
    expect(JSON.stringify(out)).not.toMatch(VENDOR_FIELDS);
    expect(out.usage).toEqual({
      prompt_tokens: 132,
      completion_tokens: 52,
      total_tokens: 184,
      completion_tokens_details: { reasoning_tokens: 23 },
    });
    expect(out.object).toBe('chat.completion');
  });

  it('throws a model_output ProviderError when there are no choices', () => {
    expect(() => normalizeCompletion({ choices: [] }, opts('groq'))).toThrow(/no choices/);
  });
});

describe('normalizeUsage', () => {
  it('does not add reasoning tokens on top of completion tokens', () => {
    const u = normalizeUsage({
      prompt_tokens: 10,
      completion_tokens: 30,
      total_tokens: 40,
      completion_tokens_details: { reasoning_tokens: 20 },
    });
    expect(u?.completion_tokens).toBe(30);
    expect(u?.total_tokens).toBe(40);
  });

  it('folds hidden thinking (total > prompt + completion) into completion tokens', () => {
    const u = normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 40 });
    expect(u).toEqual({
      prompt_tokens: 10,
      completion_tokens: 30,
      total_tokens: 40,
      completion_tokens_details: { reasoning_tokens: 25 },
    });
  });

  it('ignores garbage', () => {
    expect(normalizeUsage(undefined)).toBeUndefined();
    expect(normalizeUsage({ prompt_tokens: 'x' })?.prompt_tokens).toBe(0);
  });
});

describe('normalizeFinishReason', () => {
  it.each([
    ['stop', false, 'stop'],
    ['stop', true, 'tool_calls'],
    ['STOP', false, 'stop'],
    ['max_tokens', false, 'length'],
    ['SAFETY', false, 'content_filter'],
    [null, false, null],
  ] as const)('%s (tool call seen: %s) -> %s', (raw, saw, expected) => {
    expect(normalizeFinishReason(raw, saw)).toBe(expected);
  });
});
