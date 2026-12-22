import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { parseRoutingHeaders } from './chat.headers';

const request = (headers: Record<string, string>) =>
  ({ get: (name: string) => headers[name.toLowerCase()] }) as unknown as Request;

const ON = { chaosEnabled: true, chaosProviders: ['gemini', 'groq'] as const };

describe('parseRoutingHeaders', () => {
  it('no headers: default route, fallback on, no chaos', () => {
    const parsed = parseRoutingHeaders(request({}), ON);
    expect(parsed).toMatchObject({ route: undefined, pinned: false });
    expect(parsed.chaos.failProviders.size).toBe(0);
  });

  it('reads the literal contract header X-Tomato-Chaos: fail-provider=groq', () => {
    const parsed = parseRoutingHeaders(request({ 'x-tomato-chaos': 'fail-provider=groq' }), ON);
    expect([...parsed.chaos.failProviders]).toEqual(['groq']);
  });

  it('ignores X-Tomato-Chaos entirely when ENABLE_CHAOS_HEADER is off', () => {
    const parsed = parseRoutingHeaders(request({ 'x-tomato-chaos': 'fail-provider=groq' }), {
      ...ON,
      chaosEnabled: false,
    });
    expect(parsed.chaos.failProviders.size).toBe(0);
    expect(parsed.chaos.ignored).toEqual([]);
  });

  it('X-Tomato-Fallback is case-insensitive; empty means on', () => {
    expect(parseRoutingHeaders(request({ 'x-tomato-fallback': 'OFF' }), ON).pinned).toBe(true);
    expect(parseRoutingHeaders(request({ 'x-tomato-fallback': 'on' }), ON).pinned).toBe(false);
    expect(parseRoutingHeaders(request({ 'x-tomato-fallback': '' }), ON).pinned).toBe(false);
  });

  it('accepts route names like refund-agent and rejects odd characters', () => {
    expect(parseRoutingHeaders(request({ 'x-tomato-route': 'refund-agent' }), ON).route).toBe(
      'refund-agent',
    );
    expect(() => parseRoutingHeaders(request({ 'x-tomato-route': 'a/b' }), ON)).toThrow(
      /X-Tomato-Route/,
    );
    expect(() => parseRoutingHeaders(request({ 'x-tomato-route': 'x'.repeat(65) }), ON)).toThrow();
  });
});
