import type { BillableTokens } from '@tomato/core';
import type { ChatRequest } from '@tomato/providers';
import type { Tiktoken } from 'js-tiktoken/lite';

/**
 * Token ESTIMATE for a served request that has no provider usage: the
 * client disconnected mid-stream, or the stream broke before its usage
 * chunk (§7.3). Charges made from it are flagged `estimated`.
 *
 * o200k_base (OpenAI's tokenizer) is not exactly any of our providers'
 * tokenizers; it is a close, deterministic estimate. Never used when the
 * provider reports usage, and never characters or bytes.
 *
 * - Loaded on first use (260 ms, 2.3 MB of ranks): estimates run in the
 *   request finalizer, after the response, so no client waits for it.
 * - encode(text, [], []): text that looks like a special token
 *   ("<|endoftext|>") is counted as plain text. The library's default
 *   throws on it, which any client could trigger.
 */
let encoder: Promise<Tiktoken> | undefined;
const loadEncoder = () =>
  (encoder ??= (async () => {
    const [{ Tiktoken }, ranks] = await Promise.all([
      import('js-tiktoken/lite'),
      import('js-tiktoken/ranks/o200k_base'),
    ]);
    return new Tiktoken(ranks.default);
  })());

/** Per message and for the reply, OpenAI's published counting rule for chat formats. */
const PER_MESSAGE_TOKENS = 3;
const REPLY_PRIMING_TOKENS = 3;

export async function estimateTokens(
  request: ChatRequest,
  completionText: string,
): Promise<BillableTokens> {
  const enc = await loadEncoder();
  const count = (text: string) => (text ? enc.encode(text, [], []).length : 0);

  let prompt = REPLY_PRIMING_TOKENS;
  for (const m of request.messages) {
    prompt += PER_MESSAGE_TOKENS;
    const content = m.content;
    if (typeof content === 'string') prompt += count(content);
    else if (content) for (const part of content) prompt += count(part.text);
    if (m.role === 'assistant') {
      for (const tc of m.tool_calls ?? []) {
        prompt += count(tc.function.name) + count(tc.function.arguments);
      }
    }
  }
  if (request.tools?.length) prompt += count(JSON.stringify(request.tools));
  if (request.response_format) prompt += count(JSON.stringify(request.response_format));

  return { promptTokens: prompt, cachedPromptTokens: 0, completionTokens: count(completionText) };
}
