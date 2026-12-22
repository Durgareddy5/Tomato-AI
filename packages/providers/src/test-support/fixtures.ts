import { readFileSync } from 'node:fs';

/** Reads a recorded provider response from src/__fixtures__. */
export function fixture(name: string): string {
  return readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), 'utf8');
}

/** Splits text into random-sized pieces, like TCP reads do. */
export function randomSplits(text: string, seed: number): string[] {
  let state = seed;
  const rand = () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
  const parts: string[] = [];
  let i = 0;
  while (i < text.length) {
    const size = 1 + Math.floor(rand() * 64);
    parts.push(text.slice(i, i + size));
    i += size;
  }
  return parts;
}
