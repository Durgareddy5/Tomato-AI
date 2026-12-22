import { describe, expect, it } from 'vitest';
import {
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
  startSpan,
} from './trace-context';
import { spanIdSchema, traceIdSchema } from './trace-events';

// The W3C specification's own example.
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = '00f067aa0ba902b7';
const HEADER = `00-${TRACE}-${PARENT}-01`;

describe('traceparent', () => {
  it('parses the specification example', () => {
    expect(parseTraceparent(HEADER)).toEqual({ traceId: TRACE, parentSpanId: PARENT, flags: '01' });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['uppercase hex', HEADER.toUpperCase()],
    ['short trace id', `00-${TRACE.slice(2)}-${PARENT}-01`],
    ['all-zero trace id', `00-${'0'.repeat(32)}-${PARENT}-01`],
    ['all-zero parent id', `00-${TRACE}-${'0'.repeat(16)}-01`],
    ['version ff', `ff-${TRACE}-${PARENT}-01`],
    ['version 00 with an extra field', `${HEADER}-extra`],
    ['garbage', 'hello'],
  ])('rejects %s', (_, header) => {
    expect(parseTraceparent(header)).toBeUndefined();
  });

  it('a later version is read by its first four fields (forward compatible)', () => {
    expect(parseTraceparent(`01-${TRACE}-${PARENT}-00-future`)).toEqual({
      traceId: TRACE,
      parentSpanId: PARENT,
      flags: '00',
    });
  });

  it('continues the caller trace: same trace id, the caller span as parent, a new span, same flags', () => {
    const span = startSpan(`00-${TRACE}-${PARENT}-00`);
    expect(span).toMatchObject({ traceId: TRACE, parentSpanId: PARENT, flags: '00' });
    expect(span.spanId).not.toBe(PARENT);
    expect(formatTraceparent(span)).toBe(`00-${TRACE}-${span.spanId}-00`);
  });

  it('starts a new sampled trace when there is no valid header', () => {
    const span = startSpan('nonsense');
    expect(span.parentSpanId).toBeUndefined();
    expect(span.flags).toBe('01');
    expect(parseTraceparent(formatTraceparent(span))).toEqual({
      traceId: span.traceId,
      parentSpanId: span.spanId,
      flags: '01',
    });
  });

  it('generated ids are valid for the trace event schema, and differ', () => {
    const traces = new Set(Array.from({ length: 100 }, newTraceId));
    const spans = new Set(Array.from({ length: 100 }, newSpanId));
    expect([traces.size, spans.size]).toEqual([100, 100]);
    for (const id of traces) expect(traceIdSchema.safeParse(id).success).toBe(true);
    for (const id of spans) expect(spanIdSchema.safeParse(id).success).toBe(true);
  });
});
