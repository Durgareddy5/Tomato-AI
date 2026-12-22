import { describe, expect, it } from 'vitest';
import { newCompletionId, newId, newRequestId, newToolCallId } from './ids';

describe('ids', () => {
  it('newId returns time-ordered UUID v7 values', () => {
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it('uses OpenAI-style prefixes', () => {
    expect(newCompletionId()).toMatch(/^chatcmpl-/);
    expect(newToolCallId()).toMatch(/^call_/);
    expect(newRequestId()).toMatch(/^req_[0-9a-f]{32}$/);
  });
});
