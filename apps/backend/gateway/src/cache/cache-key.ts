import { createHash } from 'node:crypto';
import type { EffectiveCacheRule } from '@tomato/core';
import type { ChatMessage, ChatRequest } from '@tomato/providers';
import { contextSignalOf, isPersonal, normalizeQuery } from './text-signals';

/**
 * Whether a request may use the cache at all (§9.3), and its keys (§9.2).
 * Pure: these run before any lookup or embedding.
 */

/**
 * Above this temperature the answer is meant to vary: not cached (§9.3). A
 * request that sends no temperature is cached: the team's rule is its
 * opt-in, so the request does not have to opt in again.
 */
export const MAX_CACHE_TEMPERATURE = 0.3;
/** Longer questions are not cached (and the column holds at most this). */
export const MAX_QUERY_CHARS = 4000;

export interface CacheCheckInput {
  rule: EffectiveCacheRule;
  /** team_policies.cache_enabled. */
  teamEnabled: boolean;
  /** The client sent Cache-Control: no-cache or no-store. */
  clientOptOut: boolean;
  /** The end user: OpenAI `user`, else X-Tomato-User. */
  userId: string | undefined;
  /** The PII guard found values in the request. */
  piiFound: boolean;
}

export type Cacheability =
  | { cacheable: false; reason: string }
  | {
      cacheable: true;
      /** The last user message, as sent upstream. */
      query: string;
    };

/** Why the request cannot use the cache, the first reason found (§9.3). */
export function cacheabilityOf(req: ChatRequest, input: CacheCheckInput): Cacheability {
  const no = (reason: string): Cacheability => ({ cacheable: false, reason });
  if (input.rule.scope === 'none') return no('not_enabled');
  if (!input.teamEnabled) return no('team_disabled');
  if (input.clientOptOut) return no('client_no_cache');
  if (req.temperature !== undefined && req.temperature > MAX_CACHE_TEMPERATURE)
    return no('temperature');
  if (req.tools?.length || req.tool_choice !== undefined) return no('tools');
  if (
    req.messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length))
  )
    return no('tools');
  const last = req.messages.at(-1);
  if (!last || last.role !== 'user') return no('last_not_user');
  const query = textOf(last);
  // Only punctuation ("???") normalizes to nothing: no key to tell them apart.
  if (normalizeQuery(query) === '') return no('empty');
  if (query.length > MAX_QUERY_CHARS) return no('too_long');
  if (input.rule.scope === 'user' && !input.userId) return no('no_user');
  if (input.piiFound) return no('pii');
  // The whole conversation, not only the question (§9.3). The system prompt
  // is the team's own and is part of the fingerprint instead.
  for (const m of req.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = textOf(m);
    const signal = contextSignalOf(text);
    if (signal) return no(signal === 'pii' ? 'pii' : 'entities');
    if (m.role === 'user' && isPersonal(text)) return no('personal');
  }
  return { cacheable: true, query };
}

export interface CacheKeyInput {
  teamId: string;
  scope: 'team' | 'user';
  userId: string | undefined;
  /** The team policy's version (cache settings, rules). */
  teamVersion: string;
  /**
   * The routing policy that applies: answers depend on which models it
   * routes to. Its entries are keyed too, not only its version, so a change
   * to the model list alone still changes every key.
   */
  policy: {
    id: string;
    updatedAt: string;
    entries: ReadonlyArray<{ provider: string; model: string; role: string; weight: number }>;
  };
  /** Prompt registry version (Phase 9); null until then. */
  promptVersion: string | null;
}

export interface CacheKeys {
  /** sha256 of everything the answer depends on except the question. */
  fingerprint: Buffer;
  /** sha256 of the fingerprint and the normalized question. */
  exactKey: Buffer;
  /** sha256 of (team, user) for `user` scope. */
  userHash: Buffer | undefined;
  normalized: string;
}

/**
 * The fingerprint (§9.2): team, scope, user, the requested model, the
 * routing and team policy versions, the prompt version, every message but
 * the last, and every parameter that changes the answer. Temperature (at
 * most 0.3 here, or not sent), seed, the output cap and streaming do not: a finished
 * answer is the same answer, and a hit is refused to a smaller cap.
 */
export function cacheKeysOf(req: ChatRequest, query: string, input: CacheKeyInput): CacheKeys {
  const userHash =
    input.scope === 'user' && input.userId !== undefined
      ? sha256(canonicalJson(['user', input.teamId, input.userId]))
      : undefined;
  const fingerprint = sha256(
    canonicalJson({
      v: 1,
      team: input.teamId,
      scope: input.scope,
      user: userHash?.toString('hex') ?? null,
      model: req.model,
      policy: {
        id: input.policy.id,
        version: input.policy.updatedAt,
        entries: input.policy.entries.map((e) => [e.provider, e.model, e.role, e.weight]),
      },
      teamPolicy: input.teamVersion,
      prompt: input.promptVersion,
      context: req.messages.slice(0, -1).map(messageKey),
      params: {
        top_p: req.top_p ?? null,
        stop: req.stop ?? null,
        presence_penalty: req.presence_penalty ?? null,
        frequency_penalty: req.frequency_penalty ?? null,
        response_format: req.response_format ?? null,
        reasoning_effort: req.reasoning_effort ?? null,
      },
    }),
  );
  const normalized = normalizeQuery(query);
  const exactKey = sha256(Buffer.concat([fingerprint, Buffer.from([0]), Buffer.from(normalized)]));
  return { fingerprint, exactKey, userHash, normalized };
}

/** The text of a message: its string, or its text parts joined by newlines. */
export function textOf(m: ChatMessage): string {
  const content = m.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => p.text).join('\n');
  return '';
}

function messageKey(m: ChatMessage) {
  return { role: m.role, name: 'name' in m ? (m.name ?? null) : null, content: m.content ?? null };
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest();

/**
 * JSON with object keys sorted at every level, so the same request always
 * hashes the same, whatever order the client wrote its keys in. Arrays keep
 * their order (message order matters).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}
