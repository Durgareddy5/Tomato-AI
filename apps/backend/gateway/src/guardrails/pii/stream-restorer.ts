import type { ChatCompletionChunk, ChunkChoice, ToolCallDelta } from '@tomato/providers';
import type { PiiSession } from './pii-guard';
import { couldBeTokenStart } from './pii-tokens';

/**
 * Restores tokens in a stream (§8.2 "Stream-safe"). A token can arrive
 * split across chunks (`[PHO` + `NE_a7f3c9d2e1]`), so each channel (a
 * choice's content, each tool call's arguments) keeps back the tail that
 * could still become a token, at most 19 characters, and only when the
 * text so far ends inside an open `[` (§5.2). Everything else passes on at
 * once. A choice's finish chunk flushes what is left of its channels; so
 * does the end of the stream.
 */
export class StreamRestorer {
  private readonly pending = new Map<string, string>();
  private last: ChatCompletionChunk | undefined;

  constructor(private readonly session: PiiSession) {}

  async transform(chunk: ChatCompletionChunk): Promise<ChatCompletionChunk> {
    this.last = chunk;
    if (chunk.choices.length === 0) return chunk;
    const choices = await Promise.all(chunk.choices.map((c) => this.choice(c)));
    return { ...chunk, choices };
  }

  /**
   * What is still held back when the stream ends without a finish chunk,
   * as one more chunk (undefined if nothing is held).
   */
  async flush(): Promise<ChatCompletionChunk | undefined> {
    if (this.pending.size === 0 || !this.last) return undefined;
    const byChoice = new Map<number, ChunkChoice>();
    const choiceOf = (index: number) => {
      let choice = byChoice.get(index);
      if (!choice) {
        choice = { index, delta: {}, logprobs: null, finish_reason: null };
        byChoice.set(index, choice);
      }
      return choice;
    };
    for (const [key, held] of [...this.pending]) {
      this.pending.delete(key);
      const text = await this.session.restore(held);
      const parts = key.split(':');
      const choice = choiceOf(Number(parts[1]));
      if (parts[0] === 'c') choice.delta.content = text;
      else
        (choice.delta.tool_calls ??= []).push({
          index: Number(parts[2]),
          function: { arguments: text },
        });
    }
    const { id, object, created, model } = this.last;
    return { id, object, created, model, choices: [...byChoice.values()] };
  }

  private async choice(choice: ChunkChoice): Promise<ChunkChoice> {
    const final = choice.finish_reason !== null;
    const i = choice.index;
    const delta = { ...choice.delta };

    const contentKey = `c:${i}`;
    if (delta.content !== undefined || (final && this.pending.has(contentKey))) {
      delta.content = await this.pass(contentKey, delta.content ?? '', final);
    }

    const seen = new Set<number>();
    let toolCalls: ToolCallDelta[] | undefined;
    if (delta.tool_calls) {
      toolCalls = await Promise.all(
        delta.tool_calls.map(async (tc) => {
          seen.add(tc.index);
          const key = `t:${i}:${tc.index}`;
          const args = tc.function?.arguments;
          if (args === undefined && !(final && this.pending.has(key))) return tc;
          return {
            ...tc,
            function: { ...tc.function, arguments: await this.pass(key, args ?? '', final) },
          };
        }),
      );
    }
    if (final) {
      // Tool calls of this choice with text held back but no delta in this chunk.
      for (const key of [...this.pending.keys()]) {
        const [kind, choiceIndex, toolIndex] = key.split(':');
        if (kind !== 't' || Number(choiceIndex) !== i || seen.has(Number(toolIndex))) continue;
        (toolCalls ??= []).push({
          index: Number(toolIndex),
          function: { arguments: await this.pass(key, '', true) },
        });
      }
    }
    if (toolCalls) delta.tool_calls = toolCalls;
    return { ...choice, delta };
  }

  /** The restored text to send now for one channel; keeps back a possible token start. */
  private async pass(key: string, text: string, final: boolean): Promise<string> {
    const buffer = (this.pending.get(key) ?? '') + text;
    this.pending.delete(key);
    if (final) return this.session.restore(buffer);
    const open = buffer.lastIndexOf('[');
    if (open !== -1 && couldBeTokenStart(buffer.slice(open))) {
      this.pending.set(key, buffer.slice(open));
      return this.session.restore(buffer.slice(0, open));
    }
    return this.session.restore(buffer);
  }
}
