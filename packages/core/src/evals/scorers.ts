import type { EvalCase } from './eval-case';

/**
 * Deterministic scoring (docs/ARCHITECTURE.md §11.2): the same output always
 * gets the same score, with no model involved. Pure functions.
 */

/** What the model answered, as the runner received it. */
export interface ModelOutput {
  content: string | null;
  toolCalls: ReadonlyArray<{ name: string; arguments: string }>;
}

export interface Score {
  correct: boolean;
  /** Whether the JSON the scorer needed could be parsed; null when it needed none. */
  validJson: boolean | null;
  /** Why, in a few words (shown per case). */
  detail: string;
}

/**
 * The JSON object in an answer: the whole text, or inside a ```json fence,
 * or from its first `{` to its last `}` (models like to add a sentence).
 * undefined when none parses to an object.
 */
export function parseJsonAnswer(content: string | null): Record<string, unknown> | undefined {
  if (!content) return undefined;
  const text = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const candidates = [
    text,
    fenced,
    start >= 0 && end > start ? text.slice(start, end + 1) : undefined,
  ];
  for (const c of candidates) {
    if (c === undefined) continue;
    try {
      const value: unknown = JSON.parse(c);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // try the next form
    }
  }
  return undefined;
}

/** `a.b.c` in an object; undefined when any step is missing. */
export function fieldAt(value: unknown, path: string): unknown {
  let at = value;
  for (const key of path.split('.')) {
    if (at === null || typeof at !== 'object' || Array.isArray(at)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/**
 * Equal for scoring: strings ignoring case and surrounding spaces (a model
 * writing "Refunded" decided the same thing), anything else by JSON value.
 */
export function sameValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === 'string' && typeof expected === 'string') {
    return actual.trim().toLowerCase() === expected.trim().toLowerCase();
  }
  return canonical(actual) === canonical(expected);
}

function canonical(v: unknown): string {
  if (v === undefined) return 'undefined';
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  );
}

const show = (v: unknown) => (v === undefined ? 'nothing' : JSON.stringify(v).slice(0, 80));

/** What scoring needs of a case: its scorer and expectation, still paired. */
type ScorerAndExpected<C> = C extends unknown
  ? Pick<C, ('scorer' & keyof C) | ('expected' & keyof C)>
  : never;
export type ScorableCase = ScorerAndExpected<EvalCase>;

export function scoreCase(c: ScorableCase, out: ModelOutput): Score {
  switch (c.scorer) {
    case 'exact_decision': {
      const json = parseJsonAnswer(out.content);
      if (!json)
        return { correct: false, validJson: false, detail: 'the answer is not a JSON object' };
      const got = fieldAt(json, c.expected.field);
      const correct = sameValue(got, c.expected.decision);
      return {
        correct,
        validJson: true,
        detail: correct
          ? `${c.expected.field} = ${show(got)}`
          : `${c.expected.field}: expected ${show(c.expected.decision)}, got ${show(got)}`,
      };
    }
    case 'json_field': {
      const json = parseJsonAnswer(out.content);
      if (!json)
        return { correct: false, validJson: false, detail: 'the answer is not a JSON object' };
      for (const [path, want] of Object.entries(c.expected.fields)) {
        const got = fieldAt(json, path);
        if (!sameValue(got, want)) {
          return {
            correct: false,
            validJson: true,
            detail: `${path}: expected ${show(want)}, got ${show(got)}`,
          };
        }
      }
      return { correct: true, validJson: true, detail: 'every field matches' };
    }
    case 'expected_tools': {
      const names = out.toolCalls.map((t) => t.name);
      const want = c.expected.tools;
      if (names.length !== want.length || names.some((n, i) => n !== want[i])) {
        return {
          correct: false,
          validJson: null,
          detail: `tools: expected [${want.join(', ')}], got [${names.join(', ')}]`,
        };
      }
      let validJson = true;
      const expectedArgs = (c.expected.arguments ?? {}) as Record<string, Record<string, unknown>>;
      for (const [tool, args] of Object.entries(expectedArgs)) {
        const call = out.toolCalls.find((t) => t.name === tool);
        let parsed: unknown;
        try {
          parsed = call ? JSON.parse(call.arguments) : undefined;
        } catch {
          validJson = false;
        }
        for (const [path, value] of Object.entries(args)) {
          const got = fieldAt(parsed, path);
          if (!sameValue(got, value)) {
            return {
              correct: false,
              validJson,
              detail: `${tool}.${path}: expected ${show(value)}, got ${show(got)}`,
            };
          }
        }
      }
      return { correct: true, validJson, detail: `called ${want.join(', ')}` };
    }
  }
}
