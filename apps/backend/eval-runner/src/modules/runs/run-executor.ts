import { scoreCase } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import { buildEvalRequest, evalHeaders, judgeReply } from './eval-call';
import type { Gateway, GatewayReply } from './gateway-client';
import {
  cellKey,
  type ClaimedRun,
  type ResultInput,
  type RunCase,
  type RunPromptVersion,
  type RunStore,
} from './run-store';

export interface RunExecutorOptions {
  store: RunStore;
  gateway: Gateway;
  logger: Logger;
  /** Calls in flight at once. */
  concurrency: number;
  /** Heartbeats are sent every staleMs / 4; older than staleMs = abandoned. */
  staleMs: number;
  /** Retries of one call after a retryable 429. */
  maxRetries: number;
  /** Injectable for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The longest answer text kept in a result row (the full answer is in the trace preview, if sampled). */
const MAX_OUTPUT_CHARS = 20_000;

/** One cell: a case, run with one prompt version on one model. */
interface Cell {
  c: RunCase;
  version: RunPromptVersion;
  model: string;
}

/**
 * Runs eval runs to completion (§11.2):
 *
 * 1. Claim the oldest queued (or abandoned) run: SKIP LOCKED, so any number
 *    of runners share the queue without ever taking the same run.
 * 2. Skip the cells already recorded: a run taken over after a crash
 *    resumes where it stopped, and results are written once
 *    (ON CONFLICT DO NOTHING), so a cell is never scored twice.
 * 3. Call the gateway for every remaining cell, `concurrency` at a time,
 *    interleaving models so no single provider takes the whole burst.
 * 4. Score each answer with the case's deterministic scorer.
 * 5. Finish: succeeded; failed when nothing more can succeed (bad key,
 *    budget used up); back to the queue on shutdown.
 */
export class RunExecutor {
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly o: RunExecutorOptions) {
    this.sleep = o.sleep ?? abortableSleep;
  }

  /** Polls for runs until `signal` aborts. */
  async run(signal: AbortSignal, pollMs: number): Promise<void> {
    while (!signal.aborted) {
      let found = false;
      try {
        found = await this.runOnce(signal);
      } catch (error) {
        // Postgres down, say: the run stays `running` and is taken over once its heartbeat is stale.
        this.o.logger.error({ err: error }, 'eval run interrupted; it will be resumed');
      }
      if (!found) await this.sleep(pollMs, signal);
    }
  }

  /** Claims and executes one run; false when the queue was empty. */
  async runOnce(signal: AbortSignal): Promise<boolean> {
    const run = await this.o.store.claim(this.o.staleMs);
    if (!run) return false;
    await this.execute(run, signal);
    return true;
  }

  private async execute(run: ClaimedRun, signal: AbortSignal): Promise<void> {
    const log = this.o.logger.child({ runId: run.id });
    const [cases, versions, done] = await Promise.all([
      this.o.store.cases(run.datasetVersionId),
      this.o.store.promptVersions(run.promptVersionIds),
      this.o.store.doneCells(run.id),
    ]);
    const versionOf = new Map(versions.map((v) => [v.id, v]));
    const missing = run.promptVersionIds.filter((id) => !versionOf.has(id));
    if (missing.length > 0) {
      await this.o.store.finish(
        run.id,
        'failed',
        `prompt versions not found: ${missing.join(', ')}`,
      );
      return;
    }

    const cells: Cell[] = [];
    for (const c of cases) {
      for (const id of run.promptVersionIds) {
        for (const model of run.models) {
          if (!done.has(cellKey(c.id, id, model)))
            cells.push({ c, version: versionOf.get(id)!, model });
        }
      }
    }
    log.info({ cells: cells.length, alreadyDone: done.size }, 'eval run started');

    // Stops this run's calls: shutdown, a fatal reply, or the run taken from us.
    const stop = new AbortController();
    const onShutdown = () => stop.abort();
    signal.addEventListener('abort', onShutdown, { once: true });
    let fatal: string | undefined;
    let lost = false;
    const beat = setInterval(
      () => {
        this.o.store
          .heartbeat(run.id)
          .then((ours) => {
            if (!ours && !stop.signal.aborted) {
              lost = true;
              stop.abort();
            }
          })
          .catch((error: unknown) => log.warn({ err: error }, 'eval heartbeat failed'));
      },
      Math.max(1_000, Math.floor(this.o.staleMs / 4)),
    );

    let recorded = 0;
    try {
      let next = 0;
      const worker = async () => {
        while (!stop.signal.aborted && next < cells.length) {
          const cell = cells[next++]!;
          const result = await this.evaluate(run, cell, stop.signal);
          if (result.kind === 'fatal') {
            fatal ??= result.error;
            stop.abort();
          } else if (result.kind === 'result') {
            await this.o.store.insertResult(result.row);
            recorded++;
          }
        }
      };
      // allSettled, then the first error: no worker is left running behind a failure.
      const settled = await Promise.allSettled(
        Array.from({ length: Math.min(this.o.concurrency, cells.length) }, () =>
          worker().catch((error: unknown) => {
            stop.abort();
            throw error;
          }),
        ),
      );
      const failure = settled.find((s) => s.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      clearInterval(beat);
      signal.removeEventListener('abort', onShutdown);
    }

    if (fatal) {
      await this.o.store.finish(run.id, 'failed', fatal);
      log.warn({ error: fatal }, 'eval run failed');
    } else if (lost) {
      log.warn('eval run was taken over or finished elsewhere; stopped');
    } else if (signal.aborted && recorded < cells.length) {
      await this.o.store.release(run.id);
      log.info('eval run released for another runner (shutdown)');
    } else {
      await this.o.store.finish(run.id, 'succeeded');
      log.info('eval run succeeded');
    }
  }

  /** One cell: a result row to record, a fatal reply, or nothing (stopped mid-call). */
  private async evaluate(
    run: ClaimedRun,
    { c, version, model }: Cell,
    signal: AbortSignal,
  ): Promise<
    { kind: 'result'; row: ResultInput } | { kind: 'fatal'; error: string } | { kind: 'stopped' }
  > {
    const base = { runId: run.id, caseId: c.id, promptVersionId: version.id, model };
    const failed = (error: string, reply?: GatewayReply): { kind: 'result'; row: ResultInput } => ({
      kind: 'result',
      row: {
        ...base,
        requestId: reply?.requestId ?? null,
        httpStatus: reply?.status ?? null,
        output: null,
        correct: null,
        validJson: null,
        detail: null,
        error,
        latencyMs: reply?.latencyMs ?? null,
        promptTokens: null,
        completionTokens: null,
      },
    });

    const built = buildEvalRequest(run, version, c, model);
    if (!built.ok) return failed(built.error);

    for (let attempt = 0; ; attempt++) {
      let reply: GatewayReply;
      try {
        reply = await this.o.gateway.chat({
          body: built.body,
          headers: evalHeaders(run.id),
          signal,
        });
      } catch (error) {
        if (signal.aborted) return { kind: 'stopped' };
        const name = (error as Error).name;
        return failed(
          name === 'TimeoutError'
            ? 'timeout: no answer in time'
            : `network: ${(error as Error).message}`,
        );
      }
      const verdict = judgeReply(reply);
      switch (verdict.kind) {
        case 'answered': {
          const score = scoreCase(c, verdict.output);
          return {
            kind: 'result',
            row: {
              ...base,
              requestId: reply.requestId,
              httpStatus: reply.status,
              output: {
                content: verdict.output.content?.slice(0, MAX_OUTPUT_CHARS) ?? null,
                tool_calls: verdict.output.toolCalls,
              },
              correct: score.correct,
              validJson: score.validJson,
              detail: score.detail,
              error: null,
              latencyMs: reply.latencyMs,
              promptTokens: verdict.promptTokens,
              completionTokens: verdict.completionTokens,
            },
          };
        }
        case 'retry':
          if (attempt >= this.o.maxRetries) {
            return failed(`rate limited: still 429 after ${attempt} retries`, reply);
          }
          await this.sleep(verdict.waitMs, signal);
          if (signal.aborted) return { kind: 'stopped' };
          continue;
        case 'failed':
          return failed(verdict.error, reply);
        case 'fatal':
          return { kind: 'fatal', error: verdict.error };
      }
    }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
