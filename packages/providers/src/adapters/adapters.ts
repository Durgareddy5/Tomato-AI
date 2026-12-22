import type { Logger } from '@tomato/observability';
import {
  OpenAICompatibleAdapter,
  toWireMessage,
  type CallContext,
} from '../http/openai-compatible';
import {
  SIGNATURE_PLACEHOLDER,
  type ThoughtSignatureStore,
} from '../signatures/thought-signatures';
import type { ChatMessage } from '../types';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

/** Groq is OpenAI-compatible as-is; its extra fields are stripped by the normalizer. */
export class GroqAdapter extends OpenAICompatibleAdapter {
  constructor(options: { apiKey: string; baseUrl?: string; logger?: Logger }) {
    super({
      name: 'groq',
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? GROQ_BASE_URL,
      ...(options.logger && { logger: options.logger }),
    });
  }
}

/**
 * Gemini via its OpenAI-compatible endpoint. Differences handled here:
 * - rejects `seed`, `presence_penalty`, `frequency_penalty` (400 "Unknown
 *   name"), so they are dropped and reported in `droppedParams`;
 * - needs thought signatures echoed back on assistant tool calls.
 */
export class GeminiAdapter extends OpenAICompatibleAdapter {
  private readonly store: ThoughtSignatureStore;

  constructor(options: {
    apiKey: string;
    signatureStore: ThoughtSignatureStore;
    baseUrl?: string;
    logger?: Logger;
  }) {
    super({
      name: 'gemini',
      baseUrl: options.baseUrl ?? GEMINI_BASE_URL,
      apiKey: options.apiKey,
      unsupportedParams: ['seed', 'presence_penalty', 'frequency_penalty'],
      signatureStore: options.signatureStore,
      ...(options.logger && { logger: options.logger }),
    });
    this.store = options.signatureStore;
  }

  /**
   * Re-attaches thought signatures to assistant tool calls. Costs one Redis
   * MGET, and only when the history actually contains tool calls.
   * Gemini puts the signature on the first call of each step (parallel calls
   * after it have none), so the placeholder also goes only on the first.
   */
  protected override async toWireMessages(
    messages: ChatMessage[],
    ctx: CallContext,
  ): Promise<Record<string, unknown>[]> {
    const ids = messages.flatMap((m) =>
      m.role === 'assistant' ? (m.tool_calls ?? []).map((tc) => tc.id) : [],
    );
    let stored = new Map<string, string>();
    if (ids.length > 0) {
      try {
        stored = await this.store.getMany(ctx.teamId, ids);
      } catch (error) {
        // Redis down: placeholders still let the request succeed.
        this.config.logger?.warn({ err: error }, 'thought signature lookup failed');
      }
    }

    return messages.map((m) => {
      const wire = toWireMessage(m);
      if (m.role !== 'assistant' || !m.tool_calls?.length) return wire;
      wire.tool_calls = m.tool_calls.map((tc, i) => {
        const sig = stored.get(tc.id) ?? (i === 0 ? SIGNATURE_PLACEHOLDER : undefined);
        return {
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
          ...(sig && { extra_content: { google: { thought_signature: sig } } }),
        };
      });
      return wire;
    });
  }
}

/** Our mock-llm service (apps/backend/mock-llm). Same protocol, no real model. */
export class MockAdapter extends OpenAICompatibleAdapter {
  constructor(options: { baseUrl: string; logger?: Logger; connections?: number }) {
    super({
      name: 'mock',
      apiKey: 'mock',
      baseUrl: options.baseUrl,
      connections: options.connections ?? 256,
      ...(options.logger && { logger: options.logger }),
    });
  }
}
