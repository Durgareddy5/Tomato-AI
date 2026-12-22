import { Errors, TRACE_PREVIEW_CHARS, type RepairOutcome, type SchemaResult } from '@tomato/core';
import { cosine, type ChatRequest } from '@tomato/providers';
import type { RequestEmbedding } from '../cache/embedding-service';
import type { RequestContext } from '../common/middlewares/request-context';
import type { AuthContext } from '../modules/auth/auth.model';
import { JsonOutputValidator, type SchemaCheck } from './json-schema/json-output';
import { maskPii } from './pii/mask';
import {
  vaultScope,
  type PiiCounts,
  type PiiGuard,
  type PiiReport,
  type PiiSession,
} from './pii/pii-guard';
import { blockedTopicOf } from './topics/topic-guard';

/** What the guardrails did to a request: the request log and the trace (§10.1). */
export interface GuardrailOutcome {
  pii?: PiiReport & {
    scope: string;
    /** Filled in as the response is restored (the same object the session updates). */
    restored: PiiCounts;
  };
  blockedTopic?: string;
  /** How the topic was found: its words (phrase) or its meaning (semantic). */
  blockedBy?: 'phrase' | 'semantic';
  /** Teams with topics: whether the embedding check ran (§8.3). */
  topicCheck?: 'semantic' | 'phrase_only';
  /** The highest similarity to any of the team's topics. */
  topicSimilarity?: number;
  schema?: { result: SchemaResult; repair: RepairOutcome };
}

export interface GuardrailsOptions {
  /** Similarity to a blocked topic that blocks a request (§8.3). */
  topicThreshold?: number;
}

/**
 * Measured with gemini-embedding-2 (768, sentence-similarity task),
 * 2026-12-22: questions about a topic scored 0.82–0.88 against it, unrelated
 * questions at most 0.75. Between the two, nearer the unrelated side.
 */
export const DEFAULT_TOPIC_THRESHOLD = 0.8;

export interface Inbound {
  /** What goes upstream: PII tokenized or masked. */
  request: ChatRequest;
  session: PiiSession;
}

/**
 * Stage 6 of the hot path (§5): blocked topics, then PII. Topics first: a
 * blocked request is refused before any value is written to the vault.
 * Stage 10 (out) is restoreCompletion / StreamRestorer plus the JSON
 * check below.
 */
export class Guardrails {
  readonly json = new JsonOutputValidator();
  private readonly topicThreshold: number;

  constructor(
    private readonly pii: PiiGuard,
    options: GuardrailsOptions = {},
  ) {
    this.topicThreshold = options.topicThreshold ?? DEFAULT_TOPIC_THRESHOLD;
  }

  /**
   * `embedding`: the request's shared embedding (the cache reuses it). Without
   * one, or when it fails, only phrases are checked (recorded as phrase_only).
   */
  async inbound(
    req: ChatRequest,
    auth: AuthContext,
    ctx: RequestContext,
    embedding?: RequestEmbedding,
  ): Promise<Inbound> {
    const policy = auth.guardrails;
    const outcome: GuardrailOutcome = {};
    ctx.outcome.guardrails = outcome;

    const block = (topic: string, by: 'phrase' | 'semantic'): never => {
      outcome.blockedTopic = topic;
      outcome.blockedBy = by;
      if (policy.storePrompts) ctx.previews = { prompt: previewOf(lastUserText(req)) };
      throw Errors.contentPolicyViolation(
        `This request mentions a topic your team has blocked: "${topic}".`,
      );
    };

    const topic = blockedTopicOf(req, policy.blockedTopics);
    if (topic) block(topic, 'phrase');
    if (policy.blockedTopics.length > 0) {
      const near = await this.nearestTopic(req, policy.blockedTopics, embedding);
      if (near) {
        outcome.topicCheck = 'semantic';
        outcome.topicSimilarity = Math.round(near.similarity * 10_000) / 10_000;
        if (near.similarity >= this.topicThreshold) block(near.topic, 'semantic');
      } else {
        outcome.topicCheck = 'phrase_only';
      }
    }

    const scope = vaultScope(ctx);
    const { request, session, report } = await this.pii.protect(req, {
      teamId: auth.teamId,
      scope,
      requestId: ctx.requestId,
      policy,
    });
    outcome.pii = { ...report, scope, restored: session.restored };
    if (policy.storePrompts) ctx.previews = { prompt: previewOf(lastUserText(request)) };
    return { request, session };
  }

  /**
   * The topic nearest in meaning to the user's last message, or undefined if
   * no embedding could be had. The text is masked first: an embedding call
   * goes to a provider, and raw PII never does (§8.2).
   */
  private async nearestTopic(
    req: ChatRequest,
    topics: readonly string[],
    embedding: RequestEmbedding | undefined,
  ): Promise<{ topic: string; similarity: number } | undefined> {
    const text = maskPii(lastUserText(req));
    if (!embedding || text.trim() === '') return undefined;
    const result = await embedding.get(text, topics);
    if (!result.ok) return undefined;
    let best: { topic: string; similarity: number } | undefined;
    result.topics.forEach((vector, i) => {
      const similarity = cosine(result.query, vector);
      if (!best || similarity > best.similarity) best = { topic: topics[i]!, similarity };
    });
    return best;
  }

  /** The response format's schema, when the client asked for json_schema with one. */
  static schemaOf(req: ChatRequest): Record<string, unknown> | undefined {
    const format = req.response_format;
    return format?.type === 'json_schema' ? format.json_schema.schema : undefined;
  }

  check(schema: Record<string, unknown>, text: string | null): SchemaCheck {
    return this.json.check(schema, text);
  }
}

/** The text of the last user message (what the user asked this time). */
export function lastUserText(req: ChatRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== 'user') continue;
    return typeof m.content === 'string' ? m.content : m.content.map((p) => p.text).join('\n');
  }
  return '';
}

/**
 * A trace preview (§10.1): at most TRACE_PREVIEW_CHARS code points, never
 * cutting a character in half, with any PII still in it masked. The text
 * is already tokenized when it went upstream; masking again also catches
 * values the model made up on its own.
 */
export function previewOf(text: string): string {
  // Mask before cutting: a mask can be longer than its value, and a value
  // cut in half would no longer be detected. The head is 4x the limit in
  // UTF-16 units (at least 2x in code points), so a value cut at its end
  // lies entirely beyond the part that is kept.
  const masked = maskPii(text.slice(0, TRACE_PREVIEW_CHARS * 4));
  return Array.from(masked).slice(0, TRACE_PREVIEW_CHARS).join('');
}
