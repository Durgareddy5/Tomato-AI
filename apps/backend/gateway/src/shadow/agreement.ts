/**
 * How close a shadow answer is to the one the client got (§11.3), 0..1.
 * Computed locally: no provider or embedding call, so shadow traffic never
 * spends the quota the cache and the topic check share.
 *
 * - Tool calls (either side called a tool): the same tools with the same
 *   arguments, as a share of all calls made by either side.
 * - JSON (both answers parse to an object or array): the share of leaf
 *   fields, by path, that are equal on both sides.
 * - Text: word overlap (Sørensen–Dice on word bags), case and punctuation
 *   ignored. A paraphrase scores lower than it deserves: the number is a
 *   signal to compare candidates by, not a verdict on one answer.
 */
export interface Answer {
  content: string | null;
  toolCalls: ReadonlyArray<{ name: string; arguments: string }>;
}

export interface Agreement {
  score: number;
  kind: 'json' | 'text' | 'tools';
}

export function agreementOf(served: Answer, candidate: Answer): Agreement {
  if (served.toolCalls.length > 0 || candidate.toolCalls.length > 0) {
    return { score: round(toolAgreement(served.toolCalls, candidate.toolCalls)), kind: 'tools' };
  }
  const a = parseJson(served.content);
  const b = parseJson(candidate.content);
  if (a !== undefined && b !== undefined) {
    return { score: round(jsonAgreement(a, b)), kind: 'json' };
  }
  return {
    score: round(textAgreement(served.content ?? '', candidate.content ?? '')),
    kind: 'text',
  };
}

function toolAgreement(a: Answer['toolCalls'], b: Answer['toolCalls']): number {
  const key = (t: { name: string; arguments: string }) =>
    `${t.name}\u0000${canonical(t.arguments)}`;
  const left = bag(a.map(key));
  let same = 0;
  for (const k of b.map(key)) {
    const n = left.get(k) ?? 0;
    if (n > 0) {
      same++;
      left.set(k, n - 1);
    }
  }
  return (2 * same) / (a.length + b.length);
}

/** Arguments as canonical JSON (key order ignored); as given when not JSON. */
function canonical(args: string): string {
  const parsed = parseJson(args);
  return parsed === undefined ? args.trim() : JSON.stringify(sortKeys(parsed));
}

function jsonAgreement(a: unknown, b: unknown): number {
  const left = leaves(a);
  const right = leaves(b);
  const paths = new Set([...left.keys(), ...right.keys()]);
  if (paths.size === 0) return 1; // {} and {}, [] and []
  let same = 0;
  for (const p of paths) if (left.has(p) && left.get(p) === right.get(p)) same++;
  return same / paths.size;
}

/** Every leaf value by its path, as canonical JSON: {"a":{"b":1}} -> a.b = '1'. */
function leaves(value: unknown, path = '$', out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(path, '[]');
    value.forEach((v, i) => leaves(v, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) out.set(path, '{}');
    for (const [k, v] of entries) leaves(v, `${path}.${k}`, out);
  } else {
    out.set(path, JSON.stringify(value));
  }
  return out;
}

function textAgreement(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (left.length === 0 && right.length === 0) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  const counts = bag(left);
  let same = 0;
  for (const w of right) {
    const n = counts.get(w) ?? 0;
    if (n > 0) {
      same++;
      counts.set(w, n - 1);
    }
  }
  return (2 * same) / (left.length + right.length);
}

/** Lower-case words of any script (Hindi included), punctuation dropped. */
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function bag(items: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

/** An object or array; undefined for anything else (plain text, a bare number). */
function parseJson(text: string | null): unknown {
  if (!text) return undefined;
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

const round = (x: number) => Math.round(x * 10_000) / 10_000;
