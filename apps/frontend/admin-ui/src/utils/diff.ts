export type DiffLine =
  | { kind: 'same'; text: string; a: number; b: number }
  | { kind: 'removed'; text: string; a: number }
  | { kind: 'added'; text: string; b: number };

/**
 * Line diff of two texts (longest common subsequence). Prompt templates are
 * a few hundred lines at most, so the O(n·m) table is small; beyond
 * `maxCells` it degrades to "all removed, all added" rather than freeze the tab.
 * Line numbers are 1-based.
 */
export function diffLines(before: string, after: string, maxCells = 4_000_000): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const n = a.length;
  const m = b.length;
  if (n * m > maxCells) {
    return [
      ...a.map((text, i) => ({ kind: 'removed' as const, text, a: i + 1 })),
      ...b.map((text, j) => ({ kind: 'added' as const, text, b: j + 1 })),
    ];
  }
  // lcs[i][j] = LCS length of a[i..] and b[j..], in one flat array.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * w + j + 1]! + 1
          : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i]!, a: i + 1, b: j + 1 });
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
      out.push({ kind: 'removed', text: a[i]!, a: i + 1 });
      i++;
    } else {
      out.push({ kind: 'added', text: b[j]!, b: j + 1 });
      j++;
    }
  }
  while (i < n) out.push({ kind: 'removed', text: a[i]!, a: ++i });
  while (j < m) out.push({ kind: 'added', text: b[j]!, b: ++j });
  return out;
}

export interface FieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

/**
 * What changed between two JSON values (an audit entry's before/after), as
 * dotted paths. Arrays compare as whole values: a reordered list is one change.
 */
export function diffFields(before: unknown, after: unknown, prefix = ''): FieldChange[] {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => diffFields(before[k], after[k], prefix ? `${prefix}.${k}` : k));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{ path: prefix || '(value)', before, after }];
}
