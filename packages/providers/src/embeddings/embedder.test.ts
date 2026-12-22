import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../errors';
import {
  EMBEDDING_DIMENSIONS,
  GeminiEmbedder,
  MAX_EMBED_BATCH,
  SIMILARITY_TASK_PREFIX,
  cosine,
  normalize,
  parseBatch,
} from './embedder';

/** A stand-in for Gemini's batchEmbedContents, on a local port. */
interface Seen {
  url: string;
  apiKey: string | undefined;
  body: {
    requests: Array<{
      model: string;
      content: { parts: Array<{ text: string }> };
      outputDimensionality: number;
    }>;
  };
}
let server: Server;
let baseUrl: string;
const seen: Seen[] = [];
let reply: (s: Seen) => { status: number; body: unknown } = () => ({ status: 500, body: {} });

const vectorOf = (i: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, d) => d + i + 1);
const ok = (s: Seen) => ({
  status: 200,
  body: {
    embeddings: s.body.requests.map((_, i) => ({ values: vectorOf(i) })),
    usageMetadata: { promptTokenCount: 7 * s.body.requests.length },
  },
});

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const s: Seen = {
      url: req.url ?? '',
      apiKey: req.headers['x-goog-api-key'] as string | undefined,
      body: JSON.parse(raw) as Seen['body'],
    };
    seen.push(s);
    const r = reply(s);
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen.length = 0;
  reply = ok;
});

const embedder = () => new GeminiEmbedder({ apiKey: 'test-key', baseUrl });
const signal = () => AbortSignal.timeout(5_000);

describe('GeminiEmbedder', () => {
  it('sends the documented request: task prefix, 768 dims, key in a header', async () => {
    const e = embedder();
    const result = await e.embed(['hello', 'world'], signal());
    await e.close();

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/v1beta/models/gemini-embedding-2:batchEmbedContents');
    expect(seen[0]!.apiKey).toBe('test-key');
    expect(seen[0]!.body.requests[0]).toEqual({
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text: `${SIMILARITY_TASK_PREFIX}hello` }] },
      outputDimensionality: 768,
    });
    expect(result.vectors).toHaveLength(2);
    expect(result.promptTokens).toBe(14);
    // unit vectors, in order
    expect(cosine(result.vectors[0]!, result.vectors[0]!)).toBeCloseTo(1, 6);
    expect(result.vectors[0]![0]).not.toBe(result.vectors[1]![0]);
  });

  it('splits more than 100 texts into batches and adds up the tokens', async () => {
    const e = embedder();
    const texts = Array.from({ length: MAX_EMBED_BATCH + 5 }, (_, i) => `t${i}`);
    const result = await e.embed(texts, signal());
    await e.close();
    expect(seen.map((s) => s.body.requests.length)).toEqual([100, 5]);
    expect(result.vectors).toHaveLength(105);
    expect(result.promptTokens).toBe(7 * 105);
  });

  it('reports no tokens when the provider reports none', async () => {
    reply = (s) => ({ status: 200, body: { embeddings: ok(s).body.embeddings } });
    const e = embedder();
    expect((await e.embed(['x'], signal())).promptTokens).toBeUndefined();
    await e.close();
  });

  it('reads the wait of a 429 from RetryInfo in the body', async () => {
    reply = () => ({
      status: 429,
      body: {
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '25s' }],
        },
      },
    });
    const e = embedder();
    const error = await e.embed(['x'], signal()).catch((err: unknown) => err);
    await e.close();
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe('rate_limit');
    expect((error as ProviderError).retryAfterMs).toBe(25_000);
  });

  it('classifies other errors like chat calls do', async () => {
    reply = () => ({ status: 503, body: { error: { message: 'overloaded' } } });
    const e = embedder();
    const error = (await e.embed(['x'], signal()).catch((err: unknown) => err)) as ProviderError;
    await e.close();
    expect(error.kind).toBe('server');
    expect(error.retryAfterMs).toBeUndefined();
  });

  it('never sends an empty text (the API refuses it)', async () => {
    const e = embedder();
    await expect(e.embed(['ok', ''], signal())).rejects.toThrow(/empty/);
    await e.close();
    expect(seen).toHaveLength(0);
  });
});

describe('parseBatch', () => {
  const good = { embeddings: [{ values: vectorOf(0) }], usageMetadata: { promptTokenCount: 3 } };

  it('returns unit vectors and the token count', () => {
    const r = parseBatch(good, 1, EMBEDDING_DIMENSIONS);
    expect(r.promptTokens).toBe(3);
    expect(cosine(r.vectors[0]!, r.vectors[0]!)).toBeCloseTo(1, 6);
  });

  it.each([
    ['a wrong count', { embeddings: [] }, 1],
    ['no embeddings', {}, 1],
    ['null', null, 1],
    ['a wrong size', { embeddings: [{ values: [1, 2, 3] }] }, 1],
    ['non-numbers', { embeddings: [{ values: vectorOf(0).map(() => 'x') }] }, 1],
  ])('rejects %s', (_what, json, count) => {
    expect(() => parseBatch(json, count, EMBEDDING_DIMENSIONS)).toThrow(ProviderError);
  });

  it('ignores a token count that is not a whole number', () => {
    const r = parseBatch({ ...good, usageMetadata: { promptTokenCount: -1 } }, 1, 768);
    expect(r.promptTokens).toBeUndefined();
  });
});

describe('normalize / cosine', () => {
  it('scales to length 1', () => {
    const v = normalize(Float32Array.from([3, 4]));
    expect(Array.from(v)).toEqual([0.6000000238418579, 0.800000011920929]);
  });

  it('rejects zero and non-finite vectors', () => {
    expect(() => normalize(new Float32Array(3))).toThrow(ProviderError);
    expect(() => normalize(Float32Array.from([NaN, 1]))).toThrow(ProviderError);
  });

  it('refuses vectors of different sizes', () => {
    expect(() => cosine(new Float32Array(2), new Float32Array(3))).toThrow();
  });
});
