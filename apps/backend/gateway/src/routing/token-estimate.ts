import type { ChatRequest, TextContentPart } from '@tomato/providers';

/**
 * Rough input-token estimate WITHOUT a tokenizer: ~4 characters per token
 * (OpenAI's rule of thumb for English), plus a small per-message overhead.
 *
 * Used only for routing decisions (cheapest ranking, context-window
 * eligibility), never for billing: billing uses the provider's real usage.
 * It underestimates non-Latin scripts such as Hindi; if a request is then
 * really too long for a model, the provider's context-length error makes the
 * router move to a model with a larger window (§6.3).
 */
const CHARS_PER_TOKEN = 4;
const PER_MESSAGE_OVERHEAD = 4;

const textLength = (content: string | TextContentPart[] | null | undefined): number => {
  if (!content) return 0;
  if (typeof content === 'string') return content.length;
  return content.reduce((n, part) => n + part.text.length, 0);
};

export function estimateInputTokens(req: ChatRequest): number {
  let chars = 0;
  for (const m of req.messages) {
    chars += textLength(m.content);
    if (m.role === 'assistant') {
      for (const tc of m.tool_calls ?? [])
        chars += tc.function.name.length + tc.function.arguments.length;
    }
  }
  if (req.tools?.length) chars += JSON.stringify(req.tools).length;
  return Math.ceil(chars / CHARS_PER_TOKEN) + PER_MESSAGE_OVERHEAD * req.messages.length;
}

/** Output tokens assumed for the cost estimate when the client sets no limit. */
export const DEFAULT_EXPECTED_OUTPUT_TOKENS = 500;

export function expectedOutputTokens(req: ChatRequest): number {
  return req.max_completion_tokens ?? req.max_tokens ?? DEFAULT_EXPECTED_OUTPUT_TOKENS;
}
