import type { Redis } from 'ioredis';

/**
 * Gemini thought signatures (§6.10).
 *
 * Gemini 3 attaches an opaque `thought_signature` to each function call and
 * rejects the next turn with 400 "Function call is missing a
 * thought_signature" unless the assistant tool call is sent back with it.
 *
 * OpenAI clients do not know this field, so we:
 *   1. strip it from responses (clients see plain OpenAI tool calls),
 *   2. store it here keyed by team + tool_call_id (TTL 24 h),
 *   3. re-attach it when the conversation goes back to Gemini.
 *
 * If no signature exists (the tool call came from Groq after a failover, or
 * the entry expired) we send Google's documented placeholder, which tells
 * Gemini to skip validation for calls it did not generate.
 */
export const SIGNATURE_PLACEHOLDER = 'skip_thought_signature_validator';
const TTL_SECONDS = 24 * 60 * 60;

export interface ThoughtSignatureStore {
  save(
    teamId: string,
    entries: ReadonlyArray<readonly [toolCallId: string, signature: string]>,
  ): Promise<void>;
  getMany(teamId: string, toolCallIds: readonly string[]): Promise<Map<string, string>>;
}

const key = (teamId: string, toolCallId: string) => `tomato:sig:${teamId}:${toolCallId}`;

export class RedisThoughtSignatureStore implements ThoughtSignatureStore {
  constructor(private readonly redis: Redis) {}

  async save(teamId: string, entries: ReadonlyArray<readonly [string, string]>): Promise<void> {
    if (entries.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const [id, sig] of entries) pipeline.set(key(teamId, id), sig, 'EX', TTL_SECONDS);
    await pipeline.exec();
  }

  async getMany(teamId: string, toolCallIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (toolCallIds.length === 0) return result;
    const values = await this.redis.mget(...toolCallIds.map((id) => key(teamId, id)));
    values.forEach((v, i) => {
      const id = toolCallIds[i];
      if (v !== null && id !== undefined) result.set(id, v);
    });
    return result;
  }
}

/** For tests and single-process local runs. */
export class InMemoryThoughtSignatureStore implements ThoughtSignatureStore {
  private readonly entries = new Map<string, { sig: string; expiresAt: number }>();

  async save(teamId: string, entries: ReadonlyArray<readonly [string, string]>): Promise<void> {
    const expiresAt = Date.now() + TTL_SECONDS * 1000;
    for (const [id, sig] of entries) this.entries.set(key(teamId, id), { sig, expiresAt });
  }

  async getMany(teamId: string, toolCallIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const now = Date.now();
    for (const id of toolCallIds) {
      const entry = this.entries.get(key(teamId, id));
      if (entry && entry.expiresAt > now) result.set(id, entry.sig);
    }
    return result;
  }
}
