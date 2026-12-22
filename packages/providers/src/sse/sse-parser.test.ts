import { describe, expect, it } from 'vitest';
import { fixture, randomSplits } from '../test-support/fixtures';
import { SSE_DONE, SseParser } from './sse-parser';

const parseAll = (pieces: Array<string | Uint8Array>) => {
  const parser = new SseParser();
  const events = pieces.flatMap((p) => parser.push(p));
  return [...events, ...parser.end()];
};

describe('SseParser', () => {
  it('parses a recorded Groq stream identically however the bytes are split', () => {
    const text = fixture('groq-gpt-oss-20b.text.sse');
    const whole = parseAll([text]);
    expect(whole.at(-1)).toBe(SSE_DONE);
    expect(whole.length).toBeGreaterThan(5);
    for (const seed of [1, 7, 42, 99, 1234]) {
      expect(parseAll(randomSplits(text, seed))).toEqual(whole);
    }
  });

  it('keeps a multi-byte UTF-8 character that is split across reads', () => {
    const bytes = new TextEncoder().encode('data: {"t":"नमस्ते ₹"}\n\n');
    const pieces = Array.from(bytes, (b) => new Uint8Array([b])); // one byte per read
    expect(parseAll(pieces)).toEqual(['{"t":"नमस्ते ₹"}']);
  });

  it('handles CRLF and CR line endings, including CRLF split across reads', () => {
    expect(parseAll(['data: a\r', '\n\r\ndata: b\r\r'])).toEqual(['a', 'b']);
  });

  it('ignores comments and non-data fields, joins multi-line data', () => {
    const text = ': keep-alive\nevent: message\nid: 1\ndata: line1\ndata: line2\n\n';
    expect(parseAll([text])).toEqual(['line1\nline2']);
  });

  it('dispatches a final event that has no trailing blank line', () => {
    expect(parseAll(['data: last'])).toEqual(['last']);
  });
});
