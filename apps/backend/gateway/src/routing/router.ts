import { costOf, type PriceInput } from '@tomato/core';
import {
  QUALITY_SCORE,
  type ChatRequest,
  type ModelCatalog,
  type ModelSpec,
} from '@tomato/providers';
import type { RoutingPolicy, RoutingStrategy } from './routing-policy.model';
import { estimateInputTokens, expectedOutputTokens } from './token-estimate';

/**
 * The router (§6.1, §6.2, §6.5). Pure: no I/O, no clock, no randomness.
 * Everything it needs (health, latency, prices) is passed in, so every rule
 * is unit-tested directly.
 */

/** Health of one model as seen by the router (breaker + 429 cooldown). */
export type ModelHealth = 'healthy' | 'half_open' | 'open' | 'cooling_down';

export type SkipReason =
  | 'not_in_catalog'
  | 'provider_mismatch'
  | 'no_streaming'
  | 'no_tools'
  | 'no_json_mode'
  | 'no_json_schema'
  | 'context_window'
  | 'max_output_tokens'
  | 'breaker_open'
  | 'cooling_down'
  /** Added after routing: the team's budget cannot cover this model (§7.2). */
  | 'budget';

export interface RouteInput {
  request: ChatRequest;
  policy: RoutingPolicy;
  catalog: ModelCatalog;
  health: (spec: ModelSpec) => ModelHealth;
  /** Rolling p50 in ms; undefined when there are no samples yet. */
  latencyP50: (spec: ModelSpec, kind: 'ttft' | 'total') => number | undefined;
  /**
   * The price in force now, from the PricingStore: the same prices billing
   * uses, so `cheapest` ranks by what the team will actually be charged.
   */
  priceOf: (spec: ModelSpec) => PriceInput;
  /** X-Tomato-Fallback: off. Only the first choice is tried. */
  pinned: boolean;
}

export interface RoutePlan {
  requestedModel: string;
  resolution: 'explicit' | 'auto' | 'unknown_model';
  strategy: RoutingStrategy;
  /** Models to try, in order. May be empty: then nothing can serve the request. */
  candidates: ModelSpec[];
  /** Provider is set whenever the model is in the catalog (it isn't for `not_in_catalog`). */
  skipped: Array<{ model: string; provider?: string; reason: SkipReason }>;
  /** True when a model of another provider was added so chaos/outages can be survived. */
  crossProviderAdded: boolean;
  /** Human-readable, recorded on the trace as routing_reason (§6.6). */
  reason: string;
}

export function planRoute(input: RouteInput): RoutePlan {
  const { request, policy, catalog } = input;
  const skipped: RoutePlan['skipped'] = [];

  // 1. Which model did the client ask for?
  const explicit = request.model !== 'auto' ? catalog.get(request.model) : undefined;
  const resolution: RoutePlan['resolution'] = explicit
    ? 'explicit'
    : request.model === 'auto'
      ? 'auto'
      : 'unknown_model';

  // 2. Policy models: primaries ranked by strategy, then fallbacks in position order.
  const primaries: Array<{ spec: ModelSpec; position: number }> = [];
  const fallbacks: Array<{ spec: ModelSpec; position: number }> = [];
  for (const entry of policy.entries) {
    if (entry.role === 'shadow') continue; // shadow traffic is never served (§11.3)
    const spec = catalog.get(entry.model);
    if (!spec) {
      skipped.push({ model: entry.model, reason: 'not_in_catalog' });
      continue;
    }
    if (spec.provider !== entry.provider) {
      skipped.push({ model: entry.model, provider: spec.provider, reason: 'provider_mismatch' });
      continue;
    }
    (entry.role === 'primary' ? primaries : fallbacks).push({ spec, position: entry.position });
  }
  const ranked = [
    ...rank(primaries, policy.strategy, input),
    ...fallbacks.sort((a, b) => a.position - b.position).map((c) => c.spec),
  ];

  // 3. An explicitly requested catalog model goes first; the policy supplies its fallbacks.
  let ordered = explicit ? [explicit, ...ranked.filter((s) => s.id !== explicit.id)] : ranked;
  ordered = dedupe(ordered);
  if (input.pinned) ordered = ordered.slice(0, 1);

  // 4. Eligibility (§6.2). HALF-OPEN models are kept but moved to the end (last resort).
  const healthy: ModelSpec[] = [];
  const halfOpen: ModelSpec[] = [];
  for (const spec of ordered) {
    const reason = ineligibility(spec, input);
    if (reason) skipped.push({ model: spec.id, provider: spec.provider, reason });
    else if (input.health(spec) === 'half_open') halfOpen.push(spec);
    else healthy.push(spec);
  }
  let candidates = [...healthy, ...halfOpen];

  // 5. Never depend on one provider: if every candidate is from the same
  //    provider, add the best eligible model of another provider, so the
  //    request survives that provider's outage or X-Tomato-Chaos.
  //    Mock and real providers never mix: a load-test (mock) policy must not
  //    fall back to a real provider and spend real quota.
  let crossProviderAdded = false;
  const providers = new Set(candidates.map((c) => c.provider));
  if (!input.pinned && providers.size === 1 && !providers.has('mock')) {
    const others = catalog
      .list()
      .filter((s) => !providers.has(s.provider) && s.provider !== 'mock')
      .filter((s) => !ineligibility(s, input) && input.health(s) !== 'half_open');
    const best = rank(
      others.map((spec, i) => ({ spec, position: i })),
      policy.strategy,
      input,
    )[0];
    if (best) {
      candidates = [...candidates, best];
      crossProviderAdded = true;
    }
  }

  return {
    requestedModel: request.model,
    resolution,
    strategy: policy.strategy,
    candidates,
    skipped,
    crossProviderAdded,
    reason: describe(
      resolution,
      policy.strategy,
      candidates,
      skipped,
      crossProviderAdded,
      input.pinned,
    ),
  };
}

function ineligibility(spec: ModelSpec, input: RouteInput): SkipReason | undefined {
  const req = input.request;
  const caps = spec.capabilities;
  if (req.stream && !caps.streaming) return 'no_streaming';
  if ((req.tools?.length ?? 0) > 0 && req.tool_choice !== 'none' && !caps.tools) return 'no_tools';
  if (req.response_format?.type === 'json_object' && !caps.jsonMode) return 'no_json_mode';
  if (req.response_format?.type === 'json_schema' && !caps.jsonSchema) return 'no_json_schema';
  const maxOut = req.max_completion_tokens ?? req.max_tokens;
  if (maxOut !== undefined && maxOut > spec.maxOutputTokens) return 'max_output_tokens';
  if (estimateInputTokens(req) + (maxOut ?? 0) > spec.contextWindow) return 'context_window';
  const health = input.health(spec);
  if (health === 'open') return 'breaker_open';
  if (health === 'cooling_down') return 'cooling_down';
  return undefined;
}

/** Stable ranking: ties keep policy position order. */
function rank(
  items: Array<{ spec: ModelSpec; position: number }>,
  strategy: RoutingStrategy,
  input: RouteInput,
): ModelSpec[] {
  const score = scorer(strategy, input);
  return [...items]
    .map((item) => ({ ...item, score: score(item.spec) }))
    .sort((a, b) => a.score - b.score || a.position - b.position)
    .map((item) => item.spec);
}

/** Lower score = tried earlier. */
function scorer(strategy: RoutingStrategy, input: RouteInput): (spec: ModelSpec) => number {
  switch (strategy) {
    case 'cheapest': {
      const inTokens = estimateInputTokens(input.request);
      const outTokens = expectedOutputTokens(input.request);
      // Exact INR cost, at each price version's own exchange rate. Number()
      // only for sorting: a rounding there can at worst swap near-equal prices.
      return (spec) =>
        Number(
          costOf(input.priceOf(spec), {
            promptTokens: inTokens,
            cachedPromptTokens: 0,
            completionTokens: outTokens,
          }).inrUnits,
        );
    }
    case 'fastest': {
      const kind = input.request.stream ? 'ttft' : 'total';
      // No samples yet: rank after every model we have measured.
      return (spec) => input.latencyP50(spec, kind) ?? Number.POSITIVE_INFINITY;
    }
    case 'quality':
      return (spec) => -QUALITY_SCORE[spec.tier];
  }
}

function dedupe(specs: ModelSpec[]): ModelSpec[] {
  const seen = new Set<string>();
  return specs.filter((s) => !seen.has(s.id) && seen.add(s.id));
}

function describe(
  resolution: RoutePlan['resolution'],
  strategy: RoutingStrategy,
  candidates: ModelSpec[],
  skipped: RoutePlan['skipped'],
  crossProviderAdded: boolean,
  pinned: boolean,
): string {
  const parts = [`strategy=${strategy}`, `requested=${resolution}`];
  if (pinned) parts.push('pinned');
  parts.push(`order=${candidates.map((c) => c.id).join(',') || 'none'}`);
  if (skipped.length)
    parts.push(`skipped=${skipped.map((s) => `${s.model}(${s.reason})`).join(',')}`);
  if (crossProviderAdded) parts.push('cross_provider_fallback_added');
  return parts.join('; ');
}
