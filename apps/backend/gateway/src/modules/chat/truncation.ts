import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatRequest,
  FinishReason,
} from '@tomato/providers';

/**
 * What an output cap cut off (§7.2, §15A), reported apart from ordinary
 * failures: a tool call or JSON answer cut by max_tokens is not a model
 * that "broke the schema", and Phase 7's repair must not treat it as one.
 * - tool_call_arguments: a tool call's arguments are not valid JSON any more
 * - json_output: a JSON response format was requested
 * - text: plain text was cut
 */
export type Truncation = 'tool_call_arguments' | 'json_output' | 'text';

export function detectTruncation(
  finishReason: FinishReason | null | undefined,
  request: ChatRequest,
  toolArguments: readonly string[],
): Truncation | undefined {
  if (finishReason !== 'length') return undefined;
  if (toolArguments.some((args) => !isJson(args))) return 'tool_call_arguments';
  const format = request.response_format?.type;
  if (format === 'json_object' || format === 'json_schema') return 'json_output';
  return 'text';
}

export const toolArgumentsOf = (completion: ChatCompletion): string[] =>
  (completion.choices[0]?.message.tool_calls ?? []).map((tc) => tc.function.arguments);

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Collects what a stream sent: the text (for a token estimate when the
 * provider's usage never arrives), the message content alone (for the
 * JSON-schema check) and each tool call's arguments, joined per index (for
 * truncation).
 */
export class StreamRecorder {
  private readonly parts: string[] = [];
  private readonly contentParts: string[] = [];
  private readonly toolArgs = new Map<number, string>();
  private readonly toolNames = new Map<number, string>();

  record(chunk: ChatCompletionChunk): void {
    const delta = chunk.choices[0]?.delta;
    if (!delta) return;
    if (delta.content) {
      this.parts.push(delta.content);
      this.contentParts.push(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      if (tc.function?.name) {
        this.parts.push(tc.function.name);
        this.toolNames.set(tc.index, (this.toolNames.get(tc.index) ?? '') + tc.function.name);
      }
      if (tc.function?.arguments) {
        this.parts.push(tc.function.arguments);
        this.toolArgs.set(tc.index, (this.toolArgs.get(tc.index) ?? '') + tc.function.arguments);
      }
    }
  }

  text(): string {
    return this.parts.join('');
  }

  /** The message content alone (what a JSON response format applies to). */
  content(): string {
    return this.contentParts.join('');
  }

  toolArguments(): string[] {
    return [...this.toolArgs.values()];
  }

  /** Each tool call as streamed, in index order (shadow traffic compares them, §11.3). */
  toolCalls(): Array<{ name: string; arguments: string }> {
    const indexes = [...new Set([...this.toolNames.keys(), ...this.toolArgs.keys()])].sort(
      (a, b) => a - b,
    );
    return indexes.map((i) => ({
      name: this.toolNames.get(i) ?? '',
      arguments: this.toolArgs.get(i) ?? '',
    }));
  }
}
