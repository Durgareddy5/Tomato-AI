import { describe, expect, it } from 'vitest';
import { parseChaosHeader } from './chaos';

const accepted = ['gemini', 'groq'] as const;

describe('parseChaosHeader', () => {
  it.each([
    ['fail-provider=groq', ['groq'], []],
    ['fail-provider=groq,gemini', ['groq', 'gemini'], []],
    ['  Fail-Provider = GROQ ,  Gemini ', ['groq', 'gemini'], []],
    ['fail-provider=openai', [], ['openai']],
    ['fail-provider=groq,openai', ['groq'], ['openai']],
    ['fail-provider=mock', [], ['mock']], // the mock is never a chaos target
    ['slow-provider=groq', [], ['slow-provider=groq']],
    ['fail-provider=groq; fail-provider=gemini', ['groq', 'gemini'], []],
    ['fail-provider', [], ['fail-provider']],
    ['', [], []],
  ])('%j -> fail %j, ignored %j', (header, fail, ignored) => {
    const spec = parseChaosHeader(header, accepted);
    expect([...spec.failProviders]).toEqual(fail);
    expect(spec.ignored).toEqual(ignored);
  });

  it('no header -> no chaos', () => {
    expect(parseChaosHeader(undefined, accepted).failProviders.size).toBe(0);
  });
});
