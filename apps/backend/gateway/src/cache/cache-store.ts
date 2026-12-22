import type { PgPool, Redis } from '@tomato/db';
import { cosine } from '@tomato/providers';

/**
 * Where cached answers live (§9.2, §13.3, §13.7):
 * - exact layer: Redis `cache:x:<exact key>` -> the answer, with the entry's TTL;
 * - semantic layer: `platform.semantic_cache` in Postgres (pgvector).
 * Postgres is the record; Redis is a fast copy for repeated questions. Every
 * read is bounded in time by the caller, and every failure is a miss.
 */

/** A cached answer, as served. */
export interface StoredAnswer {
  id: string;
  content: string;
  /** Who wrote the answer originally. */
  provider: string;
  model: string;
  /** Visible answer tokens (reasoning excluded): a client whose cap is smaller gets no hit. */
  completionTokens: number;
}

export interface Candidate extends StoredAnswer {
  queryText: string;
  /** The same normalized question (the exact key matched). */
  exact: boolean;
  /** Cosine similarity to the query; undefined without vectors. */
  similarity: number | undefined;
}

export interface NewEntry extends StoredAnswer {
  teamId: string;
  scope: 'team' | 'user';
  userHash: Buffer | undefined;
  fingerprint: Buffer;
  exactKey: Buffer;
  queryText: string;
  /** undefined: short question (exact match only) or no embedding available. */
  embedding: Float32Array | undefined;
  createdAtMs: number;
  ttlSeconds: number;
}

export interface SearchInput {
  teamId: string;
  fingerprint: Buffer;
  exactKey: Buffer;
  vector: Float32Array | undefined;
  limit: number;
}

export interface CacheStore {
  /** Redis only; undefined on a miss or any error. */
  exact(exactKey: Buffer): Promise<StoredAnswer | undefined>;
  /** The entry with this exact key (first), then the most similar of the fingerprint. */
  search(input: SearchInput): Promise<Candidate[]>;
  /** true = stored; false = an entry with this exact key already exists. */
  put(entry: NewEntry): Promise<boolean>;
  /** Best effort: counts a hit on the entry. */
  recordHit(id: string): Promise<void>;
}

export const exactRedisKey = (exactKey: Buffer) => `cache:x:${exactKey.toString('hex')}`;

/** pgvector's text form: '[0.1,0.2,…]'. */
const toVector = (v: Float32Array) => `[${Array.from(v).join(',')}]`;

export class RedisPgCacheStore implements CacheStore {
  constructor(
    private readonly redis: Redis,
    private readonly pg: PgPool,
  ) {}

  async exact(exactKey: Buffer): Promise<StoredAnswer | undefined> {
    const raw = await this.redis.get(exactRedisKey(exactKey));
    return raw ? parseAnswer(raw) : undefined;
  }

  /**
   * Exact cosine search within the fingerprint (MATERIALIZED: the btree
   * index finds the rows, then every one is compared). A filtered HNSW scan
   * could return fewer matches than exist (§13.3).
   */
  async search(input: SearchInput): Promise<Candidate[]> {
    const { rows } = await this.pg.query<Candidate>(
      `WITH c AS MATERIALIZED (
         SELECT id, query_text, content, provider, model, completion_tokens, exact_key, embedding
           FROM platform.semantic_cache
          WHERE team_id = $1 AND fingerprint = $2 AND expires_at > now()
       )
       SELECT id::text, query_text AS "queryText", content, provider, model,
              completion_tokens AS "completionTokens",
              exact_key = $3 AS exact,
              CASE WHEN $4::vector IS NULL OR embedding IS NULL THEN NULL
                   ELSE 1 - (embedding <=> $4::vector) END AS similarity
         FROM c
        WHERE exact_key = $3 OR ($4::vector IS NOT NULL AND embedding IS NOT NULL)
        ORDER BY exact DESC, similarity DESC NULLS LAST
        LIMIT $5`,
      [
        input.teamId,
        input.fingerprint,
        input.exactKey,
        input.vector ? toVector(input.vector) : null,
        input.limit,
      ],
    );
    return rows.map((r) => ({ ...r, similarity: r.similarity ?? undefined }));
  }

  async put(entry: NewEntry): Promise<boolean> {
    const createdAt = new Date(entry.createdAtMs);
    const expiresAt = new Date(entry.createdAtMs + entry.ttlSeconds * 1000);
    const { rowCount } = await this.pg.query(
      `INSERT INTO platform.semantic_cache
         (id, team_id, scope, user_hash, fingerprint, exact_key, query_text, embedding,
          content, provider, model, completion_tokens, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (exact_key) DO NOTHING`,
      [
        entry.id,
        entry.teamId,
        entry.scope,
        entry.userHash ?? null,
        entry.fingerprint,
        entry.exactKey,
        entry.queryText,
        entry.embedding ? toVector(entry.embedding) : null,
        entry.content,
        entry.provider,
        entry.model,
        entry.completionTokens,
        createdAt,
        expiresAt,
      ],
    );
    if (!rowCount) return false;
    await this.redis
      .set(exactRedisKey(entry.exactKey), encodeAnswer(entry), 'EX', entry.ttlSeconds)
      .catch(() => undefined); // the Postgres row is enough: an exact search finds it too
    return true;
  }

  async recordHit(id: string): Promise<void> {
    await this.pg.query('UPDATE platform.semantic_cache SET hits = hits + 1 WHERE id = $1', [id]);
  }
}

const encodeAnswer = (a: StoredAnswer) =>
  JSON.stringify({
    id: a.id,
    content: a.content,
    provider: a.provider,
    model: a.model,
    completionTokens: a.completionTokens,
  });

function parseAnswer(raw: string): StoredAnswer | undefined {
  try {
    const a = JSON.parse(raw) as Partial<StoredAnswer>;
    if (
      typeof a.id === 'string' &&
      typeof a.content === 'string' &&
      typeof a.provider === 'string' &&
      typeof a.model === 'string' &&
      Number.isSafeInteger(a.completionTokens)
    ) {
      return a as StoredAnswer;
    }
  } catch {
    // a corrupt entry is a miss
  }
  return undefined;
}

/** For tests: the same rules in memory (expiry, uniqueness, exact first, cosine order). */
export class MemoryCacheStore implements CacheStore {
  readonly entries = new Map<string, NewEntry & { hits: number }>();
  /** Makes every call fail, like a database outage. */
  failing = false;

  constructor(private readonly now: () => number = Date.now) {}

  async exact(exactKey: Buffer): Promise<StoredAnswer | undefined> {
    this.check();
    const e = this.entries.get(exactKey.toString('hex'));
    return e && this.live(e) ? e : undefined;
  }

  async search(input: SearchInput): Promise<Candidate[]> {
    this.check();
    const out: Candidate[] = [];
    for (const e of this.entries.values()) {
      if (e.teamId !== input.teamId || !e.fingerprint.equals(input.fingerprint) || !this.live(e))
        continue;
      const exact = e.exactKey.equals(input.exactKey);
      const similarity =
        input.vector && e.embedding ? cosine(input.vector, e.embedding) : undefined;
      if (exact || similarity !== undefined) out.push({ ...e, exact, similarity });
    }
    return out
      .sort(
        (a, b) => Number(b.exact) - Number(a.exact) || (b.similarity ?? -2) - (a.similarity ?? -2),
      )
      .slice(0, input.limit);
  }

  async put(entry: NewEntry): Promise<boolean> {
    this.check();
    const key = entry.exactKey.toString('hex');
    if (this.entries.has(key)) return false;
    this.entries.set(key, { ...entry, hits: 0 });
    return true;
  }

  async recordHit(id: string): Promise<void> {
    for (const e of this.entries.values()) if (e.id === id) e.hits++;
  }

  private live(e: NewEntry): boolean {
    return this.now() < e.createdAtMs + e.ttlSeconds * 1000;
  }

  private check(): void {
    if (this.failing) throw new Error('cache store unavailable');
  }
}
