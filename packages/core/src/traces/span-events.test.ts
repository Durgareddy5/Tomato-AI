import { describe, expect, it } from 'vitest';
import { encodeSpanEvent, parseSpanEvent, type SpanEvent } from './span-events';

const toolSpan: SpanEvent = {
  v: 1,
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: '00f067aa0ba902b7',
  parentSpanId: 'b7ad6b7169203331',
  sessionId: 'conv-0193f1b2',
  atMs: 1_766_400_000_000,
  name: 'tool.initiate_refund',
  kind: 'tool',
  status: 'ok',
  durationMs: 12.5,
  attrs: { 'tool.decision': 'executed', 'refund.status': 'completed', 'step.index': 2 },
};

describe('span events', () => {
  it('round-trips through the stream encoding', () => {
    expect(parseSpanEvent(encodeSpanEvent(toolSpan))).toEqual(toolSpan);
  });

  it('defaults attrs to empty', () => {
    const { attrs: _attrs, ...rest } = toolSpan;
    expect(parseSpanEvent(JSON.stringify(rest))?.attrs).toEqual({});
  });

  it.each([
    ['bad JSON', '{'],
    ['wrong version', JSON.stringify({ ...toolSpan, v: 2 })],
    ['unknown kind', JSON.stringify({ ...toolSpan, kind: 'llm' })],
    ['all-zero trace id', JSON.stringify({ ...toolSpan, traceId: '0'.repeat(32) })],
    ['upper-case name', JSON.stringify({ ...toolSpan, name: 'Tool.Refund' })],
    ['negative duration', JSON.stringify({ ...toolSpan, durationMs: -1 })],
    ['nested attribute', JSON.stringify({ ...toolSpan, attrs: { 'a.b': { c: 1 } } })],
    ['long attribute', JSON.stringify({ ...toolSpan, attrs: { note: 'x'.repeat(501) } })],
    [
      'too many attributes',
      JSON.stringify({
        ...toolSpan,
        attrs: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`a${i}`, i])),
      }),
    ],
  ])('rejects %s', (_name, raw) => {
    expect(parseSpanEvent(raw)).toBeUndefined();
  });
});
