import { createLogger } from '@tomato/observability';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { Gateway, GatewayCall, GatewayReply } from './gateway-client';
import { RunExecutor } from './run-executor';
import {
  cellKey,
  type ClaimedRun,
  type ResultInput,
  type RunCase,
  type RunPromptVersion,
  type RunStore,
} from './run-store';

const silent = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

const versions: RunPromptVersion[] = [1, 2].map((n) => ({
  id: `v${n}`,
  version: n,
  template: `v${n}: decide for {{order_id}}`,
  variables: [{ name: 'order_id', type: 'string', required: true }],
  config: {},
}));

const cases: RunCase[] = ['A', 'B', 'C'].map((id, i) => ({
  id: `case-${id}`,
  position: i + 1,
  name: `case ${id}`,
  input: { variables: { order_id: id }, messages: [{ role: 'user', content: 'refund?' }] },
  scorer: 'exact_decision',
  expected: { decision: 'refunded', field: 'decision' },
}));

const RUN: ClaimedRun = {
  id: 'run-1',
  teamId: 'team-1',
  datasetVersionId: 'dv-1',
  promptVersionIds: ['v1', 'v2'],
  models: ['m-a', 'm-b'],
  settings: { temperature: 0 },
};

/** RunStore in memory, with the same once-per-cell rule as the table's UNIQUE. */
class MemoryRunStore implements RunStore {
  queue: ClaimedRun[] = [RUN];
  results = new Map<string, ResultInput>();
  status = new Map<string, { status: string; error?: string | undefined }>();
  claims = 0;
  ours = true;
  failInsertAfter = Infinity;

  async claim() {
    this.claims++;
    const run = this.queue.shift();
    if (run) this.status.set(run.id, { status: 'running' });
    return run;
  }
  async cases() {
    return cases;
  }
  async promptVersions(ids: readonly string[]) {
    return versions.filter((v) => ids.includes(v.id));
  }
  async doneCells() {
    return new Set(this.results.keys());
  }
  async insertResult(r: ResultInput) {
    if (this.results.size >= this.failInsertAfter) throw new Error('postgres down');
    const key = cellKey(r.caseId, r.promptVersionId, r.model);
    if (!this.results.has(key)) this.results.set(key, r);
  }
  async heartbeat() {
    return this.ours;
  }
  async finish(runId: string, status: 'succeeded' | 'failed', error?: string) {
    this.status.set(runId, { status, error });
  }
  async release(runId: string) {
    this.status.set(runId, { status: 'queued' });
    this.queue.push(RUN);
  }
}

const ok = (content: string): GatewayReply => ({
  status: 200,
  requestId: `req-${Math.random()}`,
  retryAfterMs: null,
  latencyMs: 10,
  body: { choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 5 } },
});

/** A gateway answering with `answer(call)`; records every call and the peak concurrency. */
class ScriptedGateway implements Gateway {
  calls: GatewayCall[] = [];
  inFlight = 0;
  peak = 0;
  constructor(
    private readonly answer: (call: GatewayCall, n: number) => Promise<GatewayReply> | GatewayReply,
  ) {}
  async chat(call: GatewayCall) {
    this.calls.push(call);
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      await new Promise((r) => setTimeout(r, 2));
      return await this.answer(call, this.calls.length);
    } finally {
      this.inFlight--;
    }
  }
}

const executor = (
  store: RunStore,
  gateway: Gateway,
  extra: { sleeps?: number[]; concurrency?: number } = {},
) =>
  new RunExecutor({
    store,
    gateway,
    logger: silent,
    concurrency: extra.concurrency ?? 3,
    staleMs: 60_000,
    maxRetries: 2,
    sleep: async (ms) => {
      extra.sleeps?.push(ms);
    },
  });

const modelOf = (call: GatewayCall) => call.body.model as string;
const systemOf = (call: GatewayCall) =>
  (call.body.messages as Array<{ content: string }>)[0]!.content;

describe('RunExecutor', () => {
  it('every case x version x model once, scored, at most `concurrency` calls at a time', async () => {
    const store = new MemoryRunStore();
    // v2 on m-b answers right; everything else answers wrong.
    const gateway = new ScriptedGateway((call) =>
      ok(
        systemOf(call).startsWith('v2') && modelOf(call) === 'm-b'
          ? '{"decision":"refunded"}'
          : 'I think we should refund',
      ),
    );
    expect(await executor(store, gateway).runOnce(new AbortController().signal)).toBe(true);

    expect(gateway.calls).toHaveLength(3 * 2 * 2);
    expect(gateway.peak).toBeLessThanOrEqual(3);
    expect(store.results.size).toBe(12);
    expect(store.status.get('run-1')).toEqual({ status: 'succeeded', error: undefined });
    const correct = [...store.results.values()].filter((r) => r.correct);
    expect(correct).toHaveLength(3);
    expect(correct.every((r) => r.promptVersionId === 'v2' && r.model === 'm-b')).toBe(true);
    const wrong = store.results.get(cellKey('case-A', 'v1', 'm-a'))!;
    expect(wrong).toMatchObject({
      correct: false,
      validJson: false,
      error: null,
      promptTokens: 50,
    });
  });

  it('interleaves models, so one provider never takes the whole burst', async () => {
    const gateway = new ScriptedGateway(() => ok('{"decision":"refunded"}'));
    await executor(new MemoryRunStore(), gateway, { concurrency: 1 }).runOnce(
      new AbortController().signal,
    );
    expect(gateway.calls.slice(0, 4).map(modelOf)).toEqual(['m-a', 'm-b', 'm-a', 'm-b']);
  });

  it('a resumed run calls only the cells not yet recorded', async () => {
    const store = new MemoryRunStore();
    await store.insertResult({
      runId: 'run-1',
      caseId: 'case-A',
      promptVersionId: 'v1',
      model: 'm-a',
      requestId: 'req-old',
      httpStatus: 200,
      output: null,
      correct: true,
      validJson: true,
      detail: 'earlier',
      error: null,
      latencyMs: 1,
      promptTokens: 1,
      completionTokens: 1,
    });
    const gateway = new ScriptedGateway(() => ok('{"decision":"refunded"}'));
    await executor(store, gateway).runOnce(new AbortController().signal);
    expect(gateway.calls).toHaveLength(11);
    expect(store.results.get(cellKey('case-A', 'v1', 'm-a'))!.detail).toBe('earlier');
  });

  it('retries a rate limit after its Retry-After, then gives up as a failed cell', async () => {
    const limited: GatewayReply = {
      status: 429,
      requestId: 'req-429',
      retryAfterMs: 3_000,
      latencyMs: 1,
      body: { error: { code: 'providers_rate_limited', message: 'all limited' } },
    };
    const sleeps: number[] = [];
    // The first call is limited once, then answered; m-b on case C is always limited.
    const gateway = new ScriptedGateway((call, n) => {
      const always = modelOf(call) === 'm-b' && systemOf(call).includes(' C');
      return n === 1 || always ? limited : ok('{"decision":"refunded"}');
    });
    const store = new MemoryRunStore();
    await executor(store, gateway, { sleeps }).runOnce(new AbortController().signal);

    expect(sleeps.every((ms) => ms === 3_000)).toBe(true);
    const gaveUp = [...store.results.values()].filter((r) => r.error);
    expect(gaveUp).toHaveLength(2); // case C, m-b, for v1 and v2
    expect(gaveUp[0]).toMatchObject({ correct: null, httpStatus: 429, requestId: 'req-429' });
    expect(gaveUp[0]!.error).toBe('rate limited: still 429 after 2 retries');
    expect(store.status.get('run-1')!.status).toBe('succeeded');
  });

  it('a refused key stops the run: failed, with the reason, and no more calls', async () => {
    const store = new MemoryRunStore();
    const gateway = new ScriptedGateway(() => ({
      status: 401,
      requestId: null,
      retryAfterMs: null,
      latencyMs: 1,
      body: { error: { code: 'invalid_api_key', message: 'Invalid or missing API key.' } },
    }));
    await executor(store, gateway, { concurrency: 1 }).runOnce(new AbortController().signal);
    expect(gateway.calls).toHaveLength(1);
    expect(store.results.size).toBe(0);
    expect(store.status.get('run-1')).toEqual({
      status: 'failed',
      error: 'the eval key was refused (401 invalid_api_key: Invalid or missing API key.)',
    });
  });

  it('case variables that do not fit a version: an error row, and no call', async () => {
    const store = new MemoryRunStore();
    const bad = { ...cases[0]!, input: { ...cases[0]!.input, variables: {} } };
    store.cases = async () => [bad];
    const gateway = new ScriptedGateway(() => ok('{"decision":"refunded"}'));
    await executor(store, gateway).runOnce(new AbortController().signal);
    expect(gateway.calls).toHaveLength(0);
    expect([...store.results.values()].map((r) => r.error)).toEqual(
      Array(4).fill('invalid_variables: "order_id" is required'),
    );
    expect(store.status.get('run-1')!.status).toBe('succeeded');
  });

  it('shutdown mid-run: in-flight cells are not recorded and the run goes back to the queue', async () => {
    const store = new MemoryRunStore();
    const stop = new AbortController();
    const gateway = new ScriptedGateway((call, n) => {
      if (n === 4) stop.abort();
      if (call.signal.aborted) throw new DOMException('aborted', 'AbortError');
      return ok('{"decision":"refunded"}');
    });
    await executor(store, gateway, { concurrency: 1 }).runOnce(stop.signal);
    expect(store.results.size).toBe(3);
    expect(store.status.get('run-1')!.status).toBe('queued');

    // Another runner resumes it: only the 9 missing cells are called.
    const next = new ScriptedGateway(() => ok('{"decision":"refunded"}'));
    await executor(store, next).runOnce(new AbortController().signal);
    expect(next.calls).toHaveLength(9);
    expect(store.results.size).toBe(12);
    expect(store.status.get('run-1')!.status).toBe('succeeded');
  });

  it('a database error stops every worker and leaves the run to be taken over', async () => {
    const store = new MemoryRunStore();
    store.failInsertAfter = 2;
    const gateway = new ScriptedGateway(() => ok('{"decision":"refunded"}'));
    await expect(executor(store, gateway).runOnce(new AbortController().signal)).rejects.toThrow(
      'postgres down',
    );
    const callsAtFailure = gateway.calls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(gateway.calls.length).toBe(callsAtFailure); // nothing kept running behind the failure
    expect(callsAtFailure).toBeLessThan(12);
    expect(store.status.get('run-1')!.status).toBe('running'); // stale heartbeat -> taken over
  });

  it('an empty queue: no run, nothing called', async () => {
    const store = new MemoryRunStore();
    store.queue = [];
    const gateway = new ScriptedGateway(() => ok('{}'));
    expect(await executor(store, gateway).runOnce(new AbortController().signal)).toBe(false);
    expect(gateway.calls).toHaveLength(0);
  });
});
