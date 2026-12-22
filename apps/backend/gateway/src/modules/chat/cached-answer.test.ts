import { describe, expect, it } from 'vitest';
import { CACHED_CHUNK_CHARS, cacheHeaders, cachedChunks, cachedCompletion } from './cached-answer';

const call = {
  signal: new AbortController().signal,
  teamId: 't',
  requestId: 'req_1',
  completionId: 'chatcmpl-new',
  created: 1_798_000_000,
};
const answer = (content: string) => ({
  id: 'e1',
  content,
  provider: 'gemini',
  model: 'gemini-3.1-flash-lite',
  completionTokens: 7,
});

describe('cached answers (§15A)', () => {
  it('a hit has a fresh id, the original model, and zero usage', () => {
    const c = cachedCompletion(answer('hello'), call);
    expect(c).toMatchObject({
      id: 'chatcmpl-new',
      object: 'chat.completion',
      created: 1_798_000_000,
      model: 'gemini-3.1-flash-lite',
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    expect(c.choices[0]).toMatchObject({
      message: { role: 'assistant', content: 'hello' },
      finish_reason: 'stop',
    });
  });

  it('streams in chunks that never split a character, then finish, then usage if asked', () => {
    const text = '🍅'.repeat(CACHED_CHUNK_CHARS + 3) + ' नमस्ते';
    const chunks = cachedChunks(answer(text), call, true);
    const content = chunks.flatMap((c) => c.choices.map((ch) => ch.delta.content ?? ''));
    expect(content.join('')).toBe(text);
    expect(Array.from(content[0]!)).toHaveLength(CACHED_CHUNK_CHARS);
    expect(chunks[0]!.choices[0]!.delta.role).toBe('assistant');
    expect(chunks[1]!.choices[0]!.delta.role).toBeUndefined();
    expect(chunks.at(-2)!.choices[0]!.finish_reason).toBe('stop');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { total_tokens: 0 } });
    expect(new Set(chunks.map((c) => c.id))).toEqual(new Set(['chatcmpl-new']));
    expect(cachedChunks(answer('hi'), call, false).at(-1)!.choices[0]!.finish_reason).toBe('stop');
  });

  it('headers: decision always; layer and similarity for hits', () => {
    expect(cacheHeaders(undefined)).toEqual({});
    expect(cacheHeaders({ decision: 'bypass', reason: 'tools' })).toEqual({
      'x-tomato-cache': 'bypass',
    });
    expect(cacheHeaders({ decision: 'miss', semantic: 'searched', similarity: 0.91 })).toEqual({
      'x-tomato-cache': 'miss',
    });
    expect(cacheHeaders({ decision: 'hit', layer: 'semantic', similarity: 0.9612 })).toEqual({
      'x-tomato-cache': 'hit',
      'x-tomato-cache-layer': 'semantic',
      'x-tomato-cache-similarity': '0.9612',
    });
  });
});
