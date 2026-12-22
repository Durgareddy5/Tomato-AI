import { createHash } from 'node:crypto';
import {
  EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  normalize,
  type Embedder,
  type EmbeddingResult,
} from '@tomato/providers';
import { wordsOf } from '../cache/text-signals';

/** The i-th unit axis: cosine 0 to every other axis, 1 to itself. */
export function axis(i: number): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  v[i] = 1;
  return v;
}

/** A unit vector whose cosine with axis(i) is exactly `similarity` (it leans toward axis(j)). */
export function near(i: number, similarity: number, j = i + 1): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  v[i] = similarity;
  v[j] = Math.sqrt(1 - similarity * similarity);
  return v;
}

/**
 * A deterministic embedder for tests: a vector set for a text with `set`,
 * else a bag of words (word order and repeats do not matter, any other
 * word does). Records every call; can fail, stall, or report no tokens.
 */
export class FakeEmbedder implements Embedder {
  readonly model = GEMINI_EMBEDDING_MODEL;
  readonly calls: string[][] = [];
  /** Thrown by the next calls, while set. */
  failWith: Error | undefined;
  /** Each call waits this long (it still honours the abort signal). */
  delayMs = 0;
  /** Tokens reported per text; undefined = the provider reports none. */
  tokensPerText: number | undefined = 10;
  private readonly fixed = new Map<string, Float32Array>();

  set(text: string, vector: Float32Array): this {
    this.fixed.set(text, vector);
    return this;
  }

  async embed(texts: readonly string[], signal: AbortSignal): Promise<EmbeddingResult> {
    this.calls.push([...texts]);
    if (this.delayMs > 0) await abortableDelay(this.delayMs, signal);
    if (this.failWith) throw this.failWith;
    return {
      vectors: texts.map((t) => this.fixed.get(t) ?? bagOfWords(t)),
      promptTokens:
        this.tokensPerText === undefined ? undefined : this.tokensPerText * texts.length,
    };
  }

  /** Every text sent so far, flattened. */
  get texts(): string[] {
    return this.calls.flat();
  }
}

function bagOfWords(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  // Keep axes 0-99 free for the fixed vectors tests build with axis()/near().
  for (const w of new Set(wordsOf(text))) {
    const h = createHash('sha256').update(w).digest().readUInt32BE(0);
    v[100 + (h % (EMBEDDING_DIMENSIONS - 100))]! += 1;
  }
  if (v.every((x) => x === 0)) v[EMBEDDING_DIMENSIONS - 1] = 1;
  return normalize(v);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
