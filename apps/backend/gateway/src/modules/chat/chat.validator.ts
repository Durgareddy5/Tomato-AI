import { Errors, parseRequest } from '@tomato/core';
import type { ChatRequest } from '@tomato/providers';
import { z } from 'zod';

/**
 * Validation for POST /v1/chat/completions (§15A).
 *
 * Policy for fields we do not implement:
 * - Fields that would change the answer and that we cannot honour are
 *   rejected with a clear 400 (n > 1, logprobs, audio, image input, …).
 *   Silently ignoring them would hand back something the client did not ask for.
 * - Bookkeeping fields with no effect on the output are accepted and ignored
 *   (store, metadata, service_tier, user, …).
 * - Unknown fields are ignored, so a newer SDK that sends a new optional
 *   field keeps working.
 */

const MAX_MESSAGES = 2_048;
const MAX_TOOLS = 128;

const contentPart = z
  .object({ type: z.string(), text: z.string().optional() })
  .loose()
  .superRefine((part, ctx) => {
    if (part.type !== 'text') {
      ctx.addIssue({
        code: 'custom',
        message: `Content parts of type "${part.type}" are not supported; only "text" is.`,
      });
    } else if (typeof part.text !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'A text content part needs a "text" string.' });
    }
  })
  .transform((part) => ({ type: 'text' as const, text: part.text ?? '' }));

const content = z.union([z.string(), z.array(contentPart).min(1)]);

const toolCall = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});

const message = z.discriminatedUnion('role', [
  z.object({ role: z.enum(['system', 'developer']), content, name: z.string().optional() }).loose(),
  z.object({ role: z.literal('user'), content, name: z.string().optional() }).loose(),
  z
    .object({
      role: z.literal('assistant'),
      content: content.nullish(),
      name: z.string().optional(),
      tool_calls: z.array(toolCall).optional(),
      refusal: z.string().nullish(),
    })
    .loose()
    .refine((m) => (m.content ?? null) !== null || (m.tool_calls?.length ?? 0) > 0, {
      message: 'An assistant message needs content or tool_calls.',
    }),
  z.object({ role: z.literal('tool'), content, tool_call_id: z.string().min(1) }).loose(),
]);

const tool = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Tool names: 1-64 of a-z A-Z 0-9 _ -'),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z
      .boolean()
      .nullish()
      .transform((v) => v ?? undefined),
  }),
});

const toolChoice = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({ type: z.literal('function'), function: z.object({ name: z.string().min(1) }) }),
]);

const responseFormat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: z.string().min(1).max(64),
      description: z.string().optional(),
      schema: z.record(z.string(), z.unknown()).optional(),
      strict: z
        .boolean()
        .nullish()
        .transform((v) => v ?? undefined),
    }),
  }),
]);

/** `null` is how many SDKs say "not set"; treat it like undefined. */
const opt = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((v) => (v === null ? undefined : v));

const chatRequestSchema = z
  .object({
    model: z.string().min(1).max(256),
    messages: z.array(message).min(1).max(MAX_MESSAGES),
    stream: opt(z.boolean()),
    stream_options: opt(z.object({ include_usage: z.boolean().optional() })),
    temperature: opt(z.number().min(0).max(2)),
    top_p: opt(z.number().gt(0).max(1)),
    max_tokens: opt(z.number().int().positive()),
    max_completion_tokens: opt(z.number().int().positive()),
    stop: opt(z.union([z.string(), z.array(z.string()).max(4)])),
    presence_penalty: opt(z.number().min(-2).max(2)),
    frequency_penalty: opt(z.number().min(-2).max(2)),
    seed: opt(z.number().int()),
    tools: opt(z.array(tool).max(MAX_TOOLS)),
    tool_choice: opt(toolChoice),
    parallel_tool_calls: opt(z.boolean()),
    response_format: opt(responseFormat),
    reasoning_effort: opt(z.enum(['low', 'medium', 'high'])),
    user: opt(z.string().max(256)),

    // Accepted only in the values that change nothing.
    n: opt(z.literal(1, { message: 'Only n=1 is supported.' })),
    logprobs: opt(z.literal(false, { message: 'logprobs is not supported.' })),
  })
  .loose()
  .superRefine((body, ctx) => {
    const unsupported: Record<string, string> = {
      top_logprobs: 'logprobs is not supported.',
      logit_bias: 'logit_bias is not supported.',
      audio: 'Audio output is not supported.',
      prediction: 'Predicted outputs are not supported.',
      web_search_options: 'Web search is not supported.',
      functions: 'The legacy "functions" field is not supported; use "tools".',
      function_call: 'The legacy "function_call" field is not supported; use "tool_choice".',
    };
    const raw = body as Record<string, unknown>;
    for (const [field, message] of Object.entries(unsupported)) {
      if (raw[field] !== undefined && raw[field] !== null) {
        ctx.addIssue({ code: 'custom', path: [field], message });
      }
    }
    const modalities = raw.modalities;
    if (Array.isArray(modalities) && modalities.some((m) => m !== 'text')) {
      ctx.addIssue({
        code: 'custom',
        path: ['modalities'],
        message: 'Only text output is supported.',
      });
    }
    // Both are the same limit (max_tokens is OpenAI's older name). Two
    // different values have no single meaning, so we refuse to guess.
    if (
      body.max_tokens !== undefined &&
      body.max_completion_tokens !== undefined &&
      body.max_tokens !== body.max_completion_tokens
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['max_completion_tokens'],
        message: `max_tokens (${body.max_tokens}) and max_completion_tokens (${body.max_completion_tokens}) differ; send one of them, or the same value in both.`,
      });
    }
    if (body.stream_options && body.stream !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['stream_options'],
        message: 'stream_options is only allowed when stream is true.',
      });
    }
    const choice = body.tool_choice;
    if (choice && choice !== 'none' && choice !== 'auto' && !body.tools?.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['tool_choice'],
        message: 'tool_choice requires tools.',
      });
    }
    if (
      typeof choice === 'object' &&
      !body.tools?.some((t) => t.function.name === choice.function.name)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['tool_choice'],
        message: `tool_choice names "${choice.function.name}", which is not in tools.`,
      });
    }
  });

export function validateChatRequest(body: unknown): ChatRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw Errors.invalidRequest(
      'Request body must be a JSON object (Content-Type: application/json).',
    );
  }
  const parsed = parseRequest(chatRequestSchema, body);
  // Only fields we implement leave this function. (Unknown fields inside
  // messages, e.g. extra_content, are dropped later by the adapters'
  // allow-list, toWireMessage.)
  const data = parsed as Record<string, unknown>;
  const request: Record<string, unknown> = {
    model: parsed.model,
    messages: parsed.messages,
  };
  for (const key of FORWARDED_KEYS) {
    if (data[key] !== undefined) request[key] = data[key];
  }
  return request as unknown as ChatRequest;
}

const FORWARDED_KEYS = [
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'reasoning_effort',
  'user',
] as const satisfies ReadonlyArray<keyof ChatRequest>;
