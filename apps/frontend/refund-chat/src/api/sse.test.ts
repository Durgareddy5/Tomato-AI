import { describe, expect, it } from 'vitest';
import { parseSseChunk, readSse } from './sse';

describe('SSE parsing', () => {
  it('parses complete blocks and keeps the incomplete rest', () => {
    const { events, rest } = parseSseChunk(
      'event: turn\ndata: {"turn":1}\n\n: keep-alive\n\nevent: tool\ndata: {"a":',
    );
    expect(events).toEqual([{ event: 'turn', data: '{"turn":1}' }]);
    expect(rest).toBe('event: tool\ndata: {"a":');
  });

  it('joins multi-line data and accepts CRLF', () => {
    expect(parseSseChunk('data: a\r\ndata: b\r\n\r\n').events).toEqual([
      { event: 'message', data: 'a\nb' },
    ]);
  });

  it('reads a stream split at any byte', async () => {
    const text =
      'event: thinking\ndata: {"step":1}\n\nevent: final\ndata: {"status":"refunded","message":"₹449 done"}\n\n';
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    const seen: string[] = [];
    await readSse(body, (e) => seen.push(`${e.event}:${e.data}`));
    expect(seen).toEqual([
      'thinking:{"step":1}',
      'final:{"status":"refunded","message":"₹449 done"}',
    ]);
  });
});
