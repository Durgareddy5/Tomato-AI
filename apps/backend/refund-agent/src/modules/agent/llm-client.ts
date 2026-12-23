import OpenAI from 'openai';
import { z } from 'zod';
import { FINAL_STATUSES, type FinalClaim } from './grounding';

/**
 * The agent's LLM calls (§12.1): the plain OpenAI SDK with baseURL set to
 * the gateway, exactly as any team would use it. The gateway never runs
 * tools: it returns tool_calls and the agent runs them.
 *
 * The system prompt is not in the code: every call names the registry
 * prompt (`prompt: {name, label, variables}`), and the gateway renders the
 * label's current version, with its config (tools, temperature, max
 * tokens). Promoting a new version changes the agent with no deploy.
 *
 * Headers on every call:
 * - X-Tomato-Route: refund-agent (the team's per-route policy);
 * - X-Tomato-Session-Id: the conversation, so its calls group together;
 * - traceparent: the agent turn's span, so the gateway's request spans
 *   are its children in one trace;
 * - Cache-Control: no-store: answers depend on this customer's tool
 *   results and must never be served to (or from) another conversation.
 */

/** A chat message as the agent keeps it (structurally an OpenAI message param). */
export type ToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface LlmRequest {
  messages: readonly ChatMessage[];
  /** The final turn: no tools, answer as the final_answer JSON object. */
  final: boolean;
  variables: Record<string, string>;
  sessionId: string;
  traceparent: string;
  signal?: AbortSignal | undefined;
}

export interface LlmReply {
  content: string | null;
  toolCalls: ToolCall[];
  /** The gateway's request id (X-Tomato-Request-Id): the trace row of this call. */
  requestId: string | null;
  model: string | null;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmReply>;
}

/** A gateway call that failed: an HTTP error, a timeout, or the network. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export const FINAL_ANSWER_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'final_answer',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...FINAL_STATUSES],
          description:
            'refunded: a refund was completed now; escalated: a person will handle it; not_eligible: the policy refuses it; needs_info: you need more information, or nothing was requested',
        },
        message: {
          type: 'string',
          description: "Your reply to the customer, in the customer's language",
        },
      },
      required: ['status', 'message'],
      additionalProperties: false,
    },
  },
} as const;

const finalClaimSchema = z.object({
  status: z.enum(FINAL_STATUSES),
  message: z.string().min(1).max(4_000),
});

/** The final turn's JSON, or undefined if it is not a valid final answer. */
export function parseFinalClaim(content: string | null): FinalClaim | undefined {
  if (!content) return undefined;
  try {
    const parsed = finalClaimSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface GatewayLlmOptions {
  gatewayUrl: string;
  apiKey: string;
  model: string;
  prompt: { name: string; label: string };
  route: string;
  timeoutMs: number;
}

export class GatewayLlm implements LlmClient {
  private readonly client: OpenAI;

  constructor(private readonly o: GatewayLlmOptions) {
    this.client = new OpenAI({
      apiKey: o.apiKey,
      baseURL: `${o.gatewayUrl.replace(/\/+$/, '')}/v1`,
      timeout: o.timeoutMs,
      // The gateway already fails over between providers; one SDK retry
      // covers a brief 429 (it honours Retry-After, and never retries a
      // budget_exceeded: the gateway sends x-should-retry: false).
      maxRetries: 1,
    });
  }

  async complete(request: LlmRequest): Promise<LlmReply> {
    const body = {
      model: this.o.model,
      messages: request.messages as OpenAI.Chat.ChatCompletionMessageParam[],
      // Not an OpenAI field: the gateway's registry prompt (§11.1).
      prompt: {
        name: this.o.prompt.name,
        label: this.o.prompt.label,
        variables: request.variables,
      },
      // The final turn: an explicit empty tool list wins over the prompt's
      // tools (the gateway sends none upstream), and the answer is schema-checked.
      ...(request.final && { tools: [], response_format: FINAL_ANSWER_FORMAT }),
    };
    try {
      const { data, response } = await this.client.chat.completions
        .create(body as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, {
          headers: {
            'X-Tomato-Route': this.o.route,
            'X-Tomato-Session-Id': request.sessionId,
            traceparent: request.traceparent,
            'Cache-Control': 'no-cache, no-store',
          },
          ...(request.signal && { signal: request.signal }),
        })
        .withResponse();
      const message = data.choices[0]?.message;
      return {
        content: message?.content ?? null,
        toolCalls: (message?.tool_calls ?? []).flatMap((c) =>
          c.type === 'function'
            ? [{ id: c.id, type: 'function' as const, function: { ...c.function } }]
            : [],
        ),
        requestId: response.headers.get('x-tomato-request-id'),
        model: data.model ?? null,
      };
    } catch (error) {
      if (error instanceof OpenAI.APIError) {
        throw new LlmError(
          error.message,
          error.status ?? null,
          error.code ?? null,
          error.headers?.get?.('x-tomato-request-id') ?? null,
        );
      }
      throw new LlmError(error instanceof Error ? error.message : String(error), null, null, null);
    }
  }
}
