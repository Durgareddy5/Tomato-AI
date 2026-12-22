import { ProviderError } from '../errors';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  FinishReason,
  ProviderName,
  ToolCall,
  ToolCallDelta,
  Usage,
} from '../types';

/**
 * Turns what Groq and Gemini actually send into the canonical OpenAI shapes.
 * Every rule here comes from a recorded response (src/__fixtures__):
 *
 * - Groq streams `delta.reasoning` + `delta.channel` for reasoning models and
 *   adds `x_groq`, `queue_time` etc. Not OpenAI fields: stripped.
 * - Gemini repeats `role` on every chunk; OpenAI sends it once. We send it on
 *   the first emitted chunk only.
 * - Gemini tool-call deltas have no `index`; OpenAI SDKs need it to assemble
 *   calls. We assign indexes in order of first appearance.
 * - Gemini says `finish_reason: "stop"` after a tool call; OpenAI says
 *   `tool_calls`. Agents loop on that value, so we correct it.
 * - Gemini attaches `extra_content.google.thought_signature`. We strip it from
 *   the client response and hand it to `onThoughtSignature` (see
 *   signatures/thought-signatures.ts for why it must be kept).
 * - Gemini sends cumulative usage on every chunk; Groq sends it on the last
 *   ones. Either way the last value seen is the right one.
 */

export interface NormalizeOptions {
  /** Gateway-generated id; every chunk of one response shares it. */
  id: string;
  created: number;
  /** Model name reported to the client (the model that actually answered). */
  model: string;
  provider: ProviderName;
  onThoughtSignature?: (toolCallId: string, signature: string) => void;
}

// Upstream JSON is untrusted: read it through narrow, optional types.
interface RawUsage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
  completion_tokens_details?: { reasoning_tokens?: unknown } | null;
  prompt_tokens_details?: { cached_tokens?: unknown } | null;
}

interface RawToolCall {
  index?: unknown;
  id?: unknown;
  type?: unknown;
  function?: { name?: unknown; arguments?: unknown } | null;
  extra_content?: { google?: { thought_signature?: unknown } | null } | null;
}

interface RawChoice {
  delta?: { content?: unknown; tool_calls?: unknown } | null;
  message?: { content?: unknown; tool_calls?: unknown } | null;
  finish_reason?: unknown;
}

interface RawChunk {
  choices?: unknown;
  usage?: RawUsage | null;
  x_groq?: { usage?: RawUsage | null } | null;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Normalizes token counts. Reasoning tokens stay a *subset* of
 * completion_tokens (OpenAI's convention, and what Groq already does).
 * If a provider reports total > prompt + completion, the gap is hidden
 * thinking: it is billed as output, so we fold it into completion_tokens.
 */
export function normalizeUsage(raw: RawUsage | null | undefined): Usage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const prompt = num(raw.prompt_tokens);
  let completion = num(raw.completion_tokens);
  let reasoning = num(raw.completion_tokens_details?.reasoning_tokens);
  const reportedTotal = num(raw.total_tokens);
  const hidden = reportedTotal - (prompt + completion);
  if (hidden > 0) {
    completion += hidden;
    reasoning += hidden;
  }
  const usage: Usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  if (reasoning > 0) usage.completion_tokens_details = { reasoning_tokens: reasoning };
  const cached = num(raw.prompt_tokens_details?.cached_tokens);
  if (cached > 0) usage.prompt_tokens_details = { cached_tokens: cached };
  return usage;
}

export function normalizeFinishReason(value: unknown, sawToolCall: boolean): FinishReason | null {
  if (value === null || value === undefined) return null;
  switch (String(value).toLowerCase()) {
    case 'stop':
      return sawToolCall ? 'tool_calls' : 'stop';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'content_filter':
    case 'safety':
    case 'recitation':
    case 'prohibited_content':
    case 'blocklist':
      return 'content_filter';
    default:
      return sawToolCall ? 'tool_calls' : 'stop';
  }
}

function firstChoice(raw: RawChunk): RawChoice | undefined {
  return Array.isArray(raw.choices) ? (raw.choices[0] as RawChoice | undefined) : undefined;
}

function signatureOf(tc: RawToolCall): string | undefined {
  const sig = tc.extra_content?.google?.thought_signature;
  return typeof sig === 'string' && sig.length > 0 ? sig : undefined;
}

/** Stateful: one instance per streamed response. */
export class StreamNormalizer {
  private roleSent = false;
  private readonly indexById = new Map<string, number>();
  private lastIndex = -1;
  private sawToolCall = false;
  private emittedAny = false;
  /** Latest usage reported by the provider (cumulative). */
  usage: Usage | undefined;
  finishReason: FinishReason | null = null;

  constructor(private readonly options: NormalizeOptions) {}

  /** True once a chunk with content, a tool call or a finish was emitted. */
  get started(): boolean {
    return this.emittedAny;
  }

  /** Normalizes one parsed upstream chunk; returns zero or one chunk. */
  push(raw: RawChunk): ChatCompletionChunk[] {
    const usage = normalizeUsage(raw.usage ?? raw.x_groq?.usage);
    if (usage) this.usage = usage;

    const choice = firstChoice(raw);
    if (!choice) return [];

    const delta: ChatCompletionChunk['choices'][number]['delta'] = {};
    const content = choice.delta?.content;
    if (typeof content === 'string' && content.length > 0) delta.content = content;

    const toolCalls = this.normalizeToolCallDeltas(choice.delta?.tool_calls);
    if (toolCalls.length > 0) delta.tool_calls = toolCalls;

    const finish = normalizeFinishReason(choice.finish_reason, this.sawToolCall);
    if (finish) this.finishReason = finish;

    // Reasoning-only, role-only and empty chunks carry nothing for the client.
    if (delta.content === undefined && delta.tool_calls === undefined && !finish) return [];

    if (!this.roleSent) {
      this.roleSent = true;
      delta.role = 'assistant';
    }
    this.emittedAny = true;
    return [
      {
        id: this.options.id,
        object: 'chat.completion.chunk',
        created: this.options.created,
        model: this.options.model,
        choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
      },
    ];
  }

  /** The final `choices: []` chunk sent when the client asked for usage. */
  usageChunk(): ChatCompletionChunk {
    return {
      id: this.options.id,
      object: 'chat.completion.chunk',
      created: this.options.created,
      model: this.options.model,
      choices: [],
      usage: this.usage ?? null,
    };
  }

  private normalizeToolCallDeltas(value: unknown): ToolCallDelta[] {
    if (!Array.isArray(value)) return [];
    const out: ToolCallDelta[] = [];
    for (const tc of value as RawToolCall[]) {
      if (!tc || typeof tc !== 'object') continue;
      const id = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : undefined;

      let index: number;
      if (typeof tc.index === 'number') index = tc.index;
      else if (id !== undefined) index = this.indexById.get(id) ?? this.indexById.size;
      else index = Math.max(this.lastIndex, 0); // continuation of the current call
      if (id !== undefined && !this.indexById.has(id)) this.indexById.set(id, index);
      this.lastIndex = index;
      this.sawToolCall = true;

      const sig = signatureOf(tc);
      const callId = id ?? [...this.indexById].find(([, i]) => i === index)?.[0];
      if (sig && callId) this.options.onThoughtSignature?.(callId, sig);

      const delta: ToolCallDelta = { index };
      if (id !== undefined) {
        delta.id = id;
        delta.type = 'function';
      }
      const fn: { name?: string; arguments?: string } = {};
      if (typeof tc.function?.name === 'string') fn.name = tc.function.name;
      if (typeof tc.function?.arguments === 'string') fn.arguments = tc.function.arguments;
      if (fn.name !== undefined || fn.arguments !== undefined) delta.function = fn;
      out.push(delta);
    }
    return out;
  }
}

/** Normalizes a non-streaming response body. */
export function normalizeCompletion(raw: RawChunk, options: NormalizeOptions): ChatCompletion {
  const choice = firstChoice(raw);
  const message = choice?.message;
  if (!message) {
    throw new ProviderError(`${options.provider} returned no choices`, {
      provider: options.provider,
      kind: 'model_output',
    });
  }

  const toolCalls: ToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls as RawToolCall[]) {
      if (typeof tc?.id !== 'string' || typeof tc.function?.name !== 'string') continue;
      const sig = signatureOf(tc);
      if (sig) options.onThoughtSignature?.(tc.id, sig);
      toolCalls.push({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.function.name,
          arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : '{}',
        },
      });
    }
  }

  const content =
    typeof message.content === 'string' && message.content.length > 0 ? message.content : null;
  const usage = normalizeUsage(raw.usage ?? raw.x_groq?.usage) ?? {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };

  return {
    id: options.id,
    object: 'chat.completion',
    created: options.created,
    model: options.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          refusal: null,
          ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
        },
        logprobs: null,
        finish_reason: normalizeFinishReason(choice.finish_reason, toolCalls.length > 0) ?? 'stop',
      },
    ],
    usage,
  };
}
