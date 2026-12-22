import {
  AppError,
  DEFAULT_PROMPT_LABEL,
  Errors,
  PROMPT_LABEL_PATTERN,
  PROMPT_NAME_PATTERN,
  parseRequest,
  renderTemplate,
  variableProblems,
  type PromptConfig,
  type TracePrompt,
} from '@tomato/core';
import type { ChatRequest } from '@tomato/providers';
import { z } from 'zod';
import { validateChatRequest } from '../modules/chat/chat.validator';
import type { PromptStore } from './prompt-store';

/**
 * The `prompt` request field (§11.1, §15A): render a registry prompt
 * instead of sending the system prompt in `messages`.
 *
 *   "prompt": {"name": "refund-assistant", "label": "production",
 *              "variables": {"order_id": "A-1001"}}
 */
const promptRefSchema = z
  .object({
    prompt: z
      .object({
        name: z.string().regex(PROMPT_NAME_PATTERN, 'not a valid prompt name'),
        label: z
          .string()
          .regex(PROMPT_LABEL_PATTERN, 'not a valid label')
          .default(DEFAULT_PROMPT_LABEL),
        variables: z.record(z.string(), z.unknown()).default({}),
      })
      .strict()
      .nullish(),
  })
  .loose();

export type PromptRef = { name: string; label: string; variables: Record<string, unknown> };

/** The body's `prompt`, validated; undefined when absent (or null, as SDKs send "not set"). */
export function promptRefOf(body: unknown): PromptRef | undefined {
  return parseRequest(promptRefSchema, body).prompt ?? undefined;
}

/** Config fields a request can take from its prompt version. */
const CONFIG_FIELDS = ['temperature', 'top_p', 'response_format', 'tools', 'tool_choice'] as const;

/**
 * The request with the prompt applied:
 *
 * 1. The label resolves to a version of the caller's team (never another
 *    team's: the key is part of the lookup).
 * 2. The values are checked against the version's variables.
 * 3. The rendered template becomes the first message (system); the
 *    client's messages follow unchanged.
 * 4. The version's config fills only what the client did not send: an
 *    explicit field in the request always wins.
 * 5. The merged request is validated again, as if the client had sent it:
 *    a prompt can never produce a request the gateway would refuse.
 */
export function applyPrompt(
  request: ChatRequest,
  ref: PromptRef,
  store: PromptStore,
  teamId: string,
): { request: ChatRequest; prompt: TracePrompt & { versionId: string } } {
  const entry = store.resolve(teamId, ref.name, ref.label);
  if (!entry) {
    throw Errors.notFound(
      `Prompt "${ref.name}" has no "${ref.label}" version in this team.`,
      'prompt_not_found',
    );
  }
  const problems = variableProblems(entry.variables, ref.variables);
  if (problems.length > 0) {
    const first = problems[0]!;
    throw Errors.invalidRequest(
      `Prompt "${ref.name}" v${entry.version}: ${problems.map((p) => p.message).join('; ')}.`,
      first.name ? `prompt.variables.${first.name}` : 'prompt.variables',
      'invalid_prompt_variables',
    );
  }

  const merged: Record<string, unknown> = {
    ...withConfig(request, entry.config),
    messages: [
      { role: 'system', content: renderTemplate(entry.template, ref.variables) },
      ...request.messages,
    ],
  };
  let checked: ChatRequest;
  try {
    checked = validateChatRequest(merged);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    throw Errors.invalidRequest(
      `With prompt "${ref.name}" v${entry.version}: ${error.message}`,
      error.param ?? undefined,
      'prompt_conflict',
    );
  }
  return {
    request: checked,
    prompt: {
      name: ref.name,
      label: ref.label,
      version: entry.version,
      versionId: entry.versionId,
    },
  };
}

function withConfig(request: ChatRequest, config: PromptConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { ...request };
  for (const field of CONFIG_FIELDS) {
    if (out[field] === undefined && config[field] !== undefined) out[field] = config[field];
  }
  // One output cap, under either name: the client's, if it sent one.
  if (
    config.max_tokens !== undefined &&
    request.max_tokens === undefined &&
    request.max_completion_tokens === undefined
  ) {
    out.max_tokens = config.max_tokens;
  }
  return out;
}
