import type { ChatRequest } from '@tomato/providers';

/**
 * Upper bound on a request's input tokens, used ONLY to size the temporary
 * budget reservation (§7.2). Charges always come from the provider's
 * reported usage; we never charge by bytes or characters.
 *
 * Why bytes are an upper bound: a subword tokenizer splits the text into
 * pieces that join back into the text, and every piece is at least one
 * UTF-8 byte long. So a text never has more tokens than bytes, in any script
 * (a Devanagari character is 3 bytes, so Hindi gets a looser bound, never a
 * low one). JSON escaping only adds bytes.
 *
 * What bytes miss is what the provider's chat template adds around the
 * text: role markers per message, and a preamble per request. The
 * allowances cover those. The per-request one is sized from real data: our
 * recorded gpt-oss-20b call "Say hello in five words." was 54 bytes of
 * messages but 81 prompt tokens (gpt-oss inserts a hidden system preamble of
 * about 70 tokens). billing/input-bound.test.ts replays every recorded call
 * and checks that the bound holds.
 *
 * Not counted: Gemini thought signatures that the adapter re-attaches to
 * earlier tool calls (it looks them up just before sending). Whether Gemini
 * bills them as input is checked live in Phase 4; until then the bound may
 * be low for Gemini tool-call histories.
 */
export const INPUT_ALLOWANCE = {
  perRequestTokens: 256,
  perMessageTokens: 8,
} as const;

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

export function inputTokenUpperBound(req: ChatRequest): number {
  let bytes = bytesOf(req.messages);
  if (req.tools?.length) bytes += bytesOf(req.tools);
  if (typeof req.tool_choice === 'object') bytes += bytesOf(req.tool_choice);
  if (req.response_format) bytes += bytesOf(req.response_format);
  return (
    bytes +
    INPUT_ALLOWANCE.perMessageTokens * req.messages.length +
    INPUT_ALLOWANCE.perRequestTokens
  );
}
