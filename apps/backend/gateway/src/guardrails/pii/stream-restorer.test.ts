import type { ChatCompletionChunk, ChunkChoice } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { PiiSession } from './pii-guard';
import { StreamRestorer } from './stream-restorer';

const PHONE = '[PHONE_a7f3c9d2e1]';
const EMAIL = '[EMAIL_0123456789]';
const session = () =>
  new PiiSession(
    true,
    new Map([
      ['PHONE_a7f3c9d2e1', '9876543210'],
      ['EMAIL_0123456789', 'a@b.in'],
    ]),
  );

const chunk = (
  delta: ChunkChoice['delta'],
  finish: ChunkChoice['finish_reason'] = null,
): ChatCompletionChunk => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
});

/** Runs pieces through a restorer (last one carries finish_reason) and joins what came out. */
async function relay(pieces: string[], s = session(), finish = true) {
  const restorer = new StreamRestorer(s);
  const sent: string[] = [];
  for (const [i, piece] of pieces.entries()) {
    const last = i === pieces.length - 1;
    const out = await restorer.transform(chunk({ content: piece }, last && finish ? 'stop' : null));
    sent.push(out.choices[0]?.delta.content ?? '');
  }
  const rest = await restorer.flush();
  if (rest) sent.push(rest.choices[0]?.delta.content ?? '');
  return { text: sent.join(''), sent, session: s };
}

describe('StreamRestorer', () => {
  it('restores a token split at every possible point', async () => {
    const text = `call ${PHONE} now`;
    for (let cut = 1; cut < text.length; cut++) {
      const { text: out } = await relay([text.slice(0, cut), text.slice(cut)]);
      expect(out, `cut at ${cut}`).toBe('call 9876543210 now');
    }
  });

  it('restores tokens split across many tiny chunks (one character each)', async () => {
    const text = `${PHONE}${EMAIL} and ${PHONE}`;
    const { text: out, session: s } = await relay([...text]);
    expect(out).toBe('9876543210a@b.in and 9876543210');
    expect(s.restored).toEqual({ PHONE: 2, EMAIL: 1 });
  });

  it('holds back only a possible token start, and nothing without a `[`', async () => {
    const { sent } = await relay(['Hello wor', 'ld [PHO', 'NE_a7f3c9d2e1]!'], session(), true);
    expect(sent).toEqual(['Hello wor', 'ld ', '9876543210!']);
    const plain = await relay(['no brackets ', 'at all'], session(), false);
    expect(plain.sent).toEqual(['no brackets ', 'at all']);
  });

  it('releases a `[` that turns out not to be a token as soon as that is clear', async () => {
    const { sent, text } = await relay(['see [P', 'ython] docs'], session(), false);
    expect(sent).toEqual(['see ', '[Python] docs']);
    expect(text).toBe('see [Python] docs');
  });

  it('an unknown token passes through unchanged', async () => {
    const { text } = await relay(['x [PHONE_00000', '00000] y']);
    expect(text).toBe('x [PHONE_0000000000] y');
  });

  it('a stream that ends inside a held tail: flush sends it', async () => {
    const restorer = new StreamRestorer(session());
    const first = await restorer.transform(chunk({ content: 'ends with [PHONE_a7' }));
    expect(first.choices[0]?.delta.content).toBe('ends with ');
    const rest = await restorer.flush();
    expect(rest?.choices[0]?.delta.content).toBe('[PHONE_a7');
    expect(await restorer.flush()).toBeUndefined(); // nothing twice
  });

  it('the finish chunk flushes held content (even with no content of its own)', async () => {
    const restorer = new StreamRestorer(session());
    await restorer.transform(chunk({ content: 'x [PHONE_a7f3c9d2e1' }));
    const done = await restorer.transform(chunk({}, 'stop'));
    expect(done.choices[0]).toMatchObject({
      delta: { content: '[PHONE_a7f3c9d2e1' },
      finish_reason: 'stop',
    });
  });

  it('restores tool-call arguments split across deltas, per tool index', async () => {
    const restorer = new StreamRestorer(session());
    const args: Record<number, string> = {};
    const feed = async (c: ChatCompletionChunk) => {
      const out = await restorer.transform(c);
      for (const tc of out.choices[0]?.delta.tool_calls ?? []) {
        args[tc.index] = (args[tc.index] ?? '') + (tc.function?.arguments ?? '');
      }
    };
    await feed(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 't0',
            type: 'function',
            function: { name: 'sms', arguments: '{"p":"[PHO' },
          },
        ],
      }),
    );
    await feed(
      chunk({
        tool_calls: [
          {
            index: 1,
            id: 't1',
            type: 'function',
            function: { name: 'mail', arguments: '{"e":"[EMAIL_0123' },
          },
        ],
      }),
    );
    await feed(chunk({ tool_calls: [{ index: 0, function: { arguments: 'NE_a7f3c9d2e1]"}' } }] }));
    // Index 1's tail is still held: the finish chunk must flush it.
    await feed(chunk({}, 'tool_calls'));
    expect(args[0]).toBe('{"p":"9876543210"}');
    expect(args[1]).toBe('{"e":"[EMAIL_0123');
    // …and a later piece completes it when it arrives before the finish.
    const r2 = new StreamRestorer(session());
    const a = await r2.transform(
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"e":"[EMAIL_0123' } }] }),
    );
    const b = await r2.transform(
      chunk({ tool_calls: [{ index: 0, function: { arguments: '456789]"}' } }] }, 'tool_calls'),
    );
    const joined = [a, b]
      .map((c) => c.choices[0]?.delta.tool_calls?.[0]?.function?.arguments ?? '')
      .join('');
    expect(JSON.parse(joined)).toEqual({ e: 'a@b.in' });
  });

  it('keeps every other field of the chunk, and the usage chunk untouched', async () => {
    const restorer = new StreamRestorer(session());
    const usage: ChatCompletionChunk = {
      ...chunk({}),
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    };
    expect(await restorer.transform(usage)).toBe(usage);
    const out = await restorer.transform(chunk({ role: 'assistant', content: '' }));
    expect(out.choices[0]?.delta).toEqual({ role: 'assistant', content: '' });
  });
});
