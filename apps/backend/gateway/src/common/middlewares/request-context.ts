import { newRequestId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { Usage } from '@tomato/providers';
import type { NextFunction, Request, Response } from 'express';

/** What happened to a request, filled in as it moves through the pipeline. */
export interface RequestOutcome {
  provider?: string;
  model?: string;
  stream?: boolean;
  usage?: Usage;
  finishReason?: string | null;
  errorKind?: string;
  /** Client went away before the response finished. */
  clientClosed?: boolean;
}

export interface RequestContext {
  requestId: string;
  /** performance.now() at arrival: all timings are relative to it. */
  startedAt: number;
  /** Named durations in ms (auth, validate, provider_ttft, gateway_ttft, …). */
  timings: Record<string, number>;
  outcome: RequestOutcome;
  /** Aborted when the client disconnects: cancels the upstream call. */
  abort: AbortController;
  /** Milliseconds since the request arrived. */
  elapsed(): number;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * First middleware of every request. Creates the request context and the
 * request *finalizer*: a function that runs exactly once, when the response
 * finished or the connection closed, whichever comes first (§10.3).
 *
 * Phase 1 logs one summary line. Later phases hang the off-hot-path work
 * here: budget settle, cache write, trace publish, shadow traffic. Doing it
 * in one place guarantees exactly-once, even for aborted streams.
 */
export function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get('x-request-id');
    const requestId = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : newRequestId();
    const startedAt = performance.now();

    req.ctx = {
      requestId,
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
      logger.info(
        {
          requestId,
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
