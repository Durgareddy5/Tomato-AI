import { newRequestId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { Usage } from '@tomato/providers';
import type { NextFunction, Request, Response } from 'express';
import type { CapSource } from '../../billing/affordability';
import type { BillingOutcome, BillingSession } from '../../billing/billing-session';
import type { Truncation } from '../../modules/chat/truncation';
import type { AttemptRecord } from '../../resilience/failover';
import type { RoutePlan } from '../../routing/router';

/** What happened to a request, filled in as it moves through the pipeline. */
export interface RequestOutcome {
  /** What the client sent in `model` ("auto", a catalog id or an unknown name). */
  requestedModel?: string;
  /** Served provider and model (after any fallback). */
  provider?: string;
  model?: string;
  /** True when the served model is not the plan's first choice. */
  fallback?: boolean;
  /** X-Tomato-Fallback: off was sent. */
  pinned?: boolean;
  policyId?: string;
  route?: string;
  /** Why these candidates, in this order (§6.6). */
  routingReason?: string;
  /**
   * Every provider attempt and why it failed: outcome (error kind, `chaos`,
   * `ok`, …), HTTP status, the provider's Retry-After, duration, retry flag.
   * X-Tomato-Attempts is the one-line form of this list.
   */
  attempts?: AttemptRecord[];
  /** Models not tried, with the reason (breaker_open, cooling_down, no_tools, …). */
  skipped?: RoutePlan['skipped'];
  /** Set when the request ended in 429 providers_rate_limited (§6.3). */
  providersRateLimited?: {
    retryAfterMs: number;
    waitSource: 'provider' | 'cooldown' | 'default';
  };
  /** Providers failed on purpose by X-Tomato-Chaos, and the parts that were ignored. */
  chaos?: string[];
  chaosIgnored?: string[];
  stream?: boolean;
  /** The output cap sent upstream and where it came from (§7.2, §15A). */
  maxTokens?: { value: number; source: CapSource };
  usage?: Usage;
  finishReason?: string | null;
  /** The output cap cut the answer short, and what it cut (§7.2). */
  truncated?: Truncation;
  /** What was charged to the team, from the provider's usage or an estimate (§7.2, §7.3). */
  billing?: BillingOutcome;
  errorKind?: string;
  /** Client went away before the response finished. */
  clientClosed?: boolean;
}

export interface RequestContext {
  /**
   * Ours, always generated here: budgets, the RPM window, the settle marker
   * and the ledger are keyed on it, so a client must never choose it.
   */
  requestId: string;
  /** The client's X-Request-Id, if valid: kept only to correlate with the client's logs. */
  clientRequestId?: string;
  /** performance.now() at arrival: all timings are relative to it. */
  startedAt: number;
  /** Named durations in ms (auth, validate, provider_ttft, gateway_ttft, …). */
  timings: Record<string, number>;
  outcome: RequestOutcome;
  /** Aborted when the client disconnects: cancels the upstream call. */
  abort: AbortController;
  /** Budget state; set by the admission middleware on metered routes. */
  billing?: BillingSession;
  /** Milliseconds since the request arrived. */
  elapsed(): number;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * First middleware of every request. Creates the request context and the
 * request *finalizer*: a function that runs exactly once, when the response
 * finished or the connection closed, whichever comes first (§10.3).
 *
 * It settles the request's budget (Phase 4; settle itself also waits for
 * the handler, see BillingSession), then logs one summary line. Later
 * phases hang more off-hot-path work here: cache write, trace publish,
 * shadow traffic. Doing it in one place guarantees exactly-once, even for
 * aborted streams.
 */
export function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get('x-request-id');
    const clientRequestId = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : undefined;
    const requestId = newRequestId();
    const startedAt = performance.now();

    req.ctx = {
      requestId,
      ...(clientRequestId && { clientRequestId }),
      startedAt,
      timings: {},
      outcome: {},
      abort: new AbortController(),
      elapsed: () => performance.now() - startedAt,
    };
    res.setHeader('x-tomato-request-id', requestId);

    let finalized = false;
    const finalize = (event: 'finish' | 'close') => {
      if (finalized) return;
      finalized = true;
      const ctx = req.ctx;
      if (event === 'close' && !res.writableFinished) {
        ctx.outcome.clientClosed = true;
        ctx.abort.abort(new Error('client closed connection'));
      }
      // Budget settle first (it needs the final usage), then one log line
      // with the charge in it. Never rejects.
      const settled = ctx.billing?.responseEnded() ?? Promise.resolve();
      void settled.then(() =>
        logger.info(
          {
            requestId,
            ...(clientRequestId && { clientRequestId }),
            method: req.method,
            path: req.path,
            status: res.statusCode,
            teamId: req.auth?.teamId,
            keyPrefix: req.auth?.keyPrefix,
            durationMs: Math.round(ctx.elapsed()),
            timings: roundAll(ctx.timings),
            ...ctx.outcome,
          },
          'request completed',
        ),
      );
    };
    res.once('finish', () => finalize('finish'));
    res.once('close', () => finalize('close'));
    next();
  };
}

function roundAll(timings: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(timings)) out[k] = Math.round(v * 10) / 10;
  return out;
}
