import type { TraceCache } from '@tomato/core';
import type { CallContext, ChatCompletion, ChatCompletionChunk, Usage } from '@tomato/providers';
import type { StoredAnswer } from '../../cache/cache-store';

/**
 * A cache hit in the normal response shape (§15A): a fresh id and `created`,
 * the model that wrote the answer, and usage 0 (nothing was spent). Only the
 * X-Tomato-Cache header says it came from the cache.
 */
const NO_USAGE: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

export function cachedCompletion(answer: StoredAnswer, call: CallContext): ChatCompletion {
  return {
    id: call.completionId,
    object: 'chat.completion',
    created: call.created,
    model: answer.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: answer.content, refusal: null },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: { ...NO_USAGE },
  };
}

/** Characters per content chunk when a hit is streamed. */
export const CACHED_CHUNK_CHARS = 64;

/**
 * The same answer as a stream: content chunks (never splitting a character),
 * then the finish chunk; the usage chunk only if the client asked for it.
 */
export function cachedChunks(
  answer: StoredAnswer,
  call: CallContext,
  includeUsage: boolean,
): ChatCompletionChunk[] {
  const base = {
    id: call.completionId,
    object: 'chat.completion.chunk' as const,
    created: call.created,
    model: answer.model,
  };
  const chars = Array.from(answer.content);
  const chunks: ChatCompletionChunk[] = [];
  for (let i = 0; i < chars.length; i += CACHED_CHUNK_CHARS) {
    const content = chars.slice(i, i + CACHED_CHUNK_CHARS).join('');
    chunks.push({
      ...base,
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: 'assistant', content } : { content },
          logprobs: null,
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push({
    ...base,
    choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: 'stop' }],
  });
  if (includeUsage) chunks.push({ ...base, choices: [], usage: { ...NO_USAGE } });
  return chunks;
}

/** X-Tomato-Cache (and for a hit, which layer and how similar), on every chat response. */
export function cacheHeaders(trace: TraceCache | undefined): Record<string, string> {
  if (!trace) return {};
  return {
    'x-tomato-cache': trace.decision,
    ...(trace.layer && { 'x-tomato-cache-layer': trace.layer }),
    ...(trace.decision === 'hit' &&
      trace.similarity !== undefined && {
        'x-tomato-cache-similarity': trace.similarity.toFixed(4),
      }),
  };
}
