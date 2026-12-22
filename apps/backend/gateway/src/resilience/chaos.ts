import type { ProviderName } from '@tomato/providers';

/**
 * X-Tomato-Chaos (§6.7): `fail-provider=<name>[,<name>…]`.
 *
 * Names are matched case-insensitively with spaces ignored, against exactly
 * the list GET /api/eval/providers returns (configuredRealProviders()).
 * Anything else (unknown provider, unknown directive) is ignored and
 * reported, never an error: chaos can only make the sender's own request
 * worse, it must not be able to break it in a new way.
 */
export interface ChaosSpec {
  failProviders: ReadonlySet<ProviderName>;
  /** Unrecognised parts, recorded on the trace as chaos_ignored. */
  ignored: string[];
}

export const NO_CHAOS: ChaosSpec = { failProviders: new Set(), ignored: [] };

export function parseChaosHeader(
  value: string | undefined,
  accepted: readonly ProviderName[],
): ChaosSpec {
  if (!value || value.trim() === '') return NO_CHAOS;
  const fail = new Set<ProviderName>();
  const ignored: string[] = [];
  for (const directive of value.split(';')) {
    const trimmed = directive.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const key = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    if (key !== 'fail-provider' || eq === -1) {
      ignored.push(trimmed);
      continue;
    }
    for (const raw of trimmed.slice(eq + 1).split(',')) {
      const name = raw.trim().toLowerCase();
      if (!name) continue;
      const match = accepted.find((p) => p === name);
      if (match) fail.add(match);
      else ignored.push(name);
    }
  }
  return { failProviders: fail, ignored };
}
