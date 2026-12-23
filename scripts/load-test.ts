/**
 * Load test (§17, G2): concurrent SSE streams through the gateway to the
 * mock provider, then the gateway's own overhead from its traces.
 *
 *   pnpm loadtest [--vus 50] [--duration 180] [--warmup 15] [--scenario plain|tools]
 *                 [--model mock-fast] [--gateway http://127.0.0.1:8080] [--out file.json]
 *
 * Needs: the mock provider (`pnpm dev:mock-llm`), a gateway with
 * ENABLE_MOCK_PROVIDER=true, the trace worker (traces reach Postgres through
 * it), and LOADTEST_API_KEY (`pnpm loadtest:team`).
 *
 * Overhead is what the gateway itself adds before the first byte of a
 * stream (auth, limits, budget, guardrails, routing): `overhead_ms` on each
 * trace, measured by the gateway's timers, provider time excluded. The
 * client figures (TTFT, total) are reported beside it. Exit code 1 when the
 * overhead p95 is 50 ms or more, or when requests failed.
 */
import { createPgPool } from '@tomato/db';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    vus: { type: 'string', default: '50' },
    duration: { type: 'string', default: '180' },
    warmup: { type: 'string', default: '15' },
    scenario: { type: 'string', default: 'plain' },
    model: { type: 'string', default: 'mock-fast' },
    gateway: { type: 'string', default: process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080' },
    out: { type: 'string' },
  },
});
const VUS = Number(opt.vus);
const DURATION_S = Number(opt.duration);
const WARMUP_S = Number(opt.warmup);
const SCENARIO = opt.scenario;
const P95_LIMIT_MS = 50;
if (!(VUS >= 1 && DURATION_S >= 5 && WARMUP_S >= 0) || !['plain', 'tools'].includes(SCENARIO!)) {
  throw new Error('usage: --vus >= 1, --duration >= 5, --warmup >= 0, --scenario plain|tools');
}
const { LOADTEST_API_KEY, DATABASE_URL } = process.env;
if (!LOADTEST_API_KEY || !DATABASE_URL) {
  throw new Error('LOADTEST_API_KEY (pnpm loadtest:team) and DATABASE_URL must be set (.env)');
}

const runId = `${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${randomBytes(3).toString('hex')}`;
const session = `loadtest-${runId}`;

const body = {
  model: opt.model,
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: 64,
  messages: [
    { role: 'system', content: 'You are a concise support assistant for an online store.' },
    { role: 'user', content: 'Where is my order TMT-1042? It was due yesterday.' },
  ],
  ...(SCENARIO === 'tools' && {
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_order_details',
          description: 'Look up an order by id.',
          parameters: {
            type: 'object',
            properties: { order_id: { type: 'string' } },
            required: ['order_id'],
          },
        },
      },
    ],
  }),
};

interface Sample {
  ok: boolean;
  status: number;
  ttftMs: number | null;
  totalMs: number;
}

/** One streamed request, read to the end. */
async function streamOnce(measured: boolean): Promise<Sample> {
  const started = performance.now();
  let ttftMs: number | null = null;
  try {
    const res = await fetch(`${opt.gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOADTEST_API_KEY}`,
        'content-type': 'application/json',
        'x-tomato-route': 'loadtest',
        // Warm-up requests are traced too, under another session: excluded below.
        'x-tomato-session-id': measured ? session : `${session}-warmup`,
        'cache-control': 'no-cache, no-store',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      return { ok: false, status: res.status, ttftMs, totalMs: performance.now() - started };
    }
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      if (ttftMs === null) ttftMs = performance.now() - started;
      text += decoder.decode(chunk, { stream: true });
    }
    const ok = text.includes('data: [DONE]') && !text.includes('"error"');
    return { ok, status: res.status, ttftMs, totalMs: performance.now() - started };
  } catch {
    return { ok: false, status: 0, ttftMs, totalMs: performance.now() - started };
  }
}

async function phase(seconds: number, measured: boolean): Promise<Sample[]> {
  const end = performance.now() + seconds * 1000;
  const samples: Sample[] = [];
  await Promise.all(
    Array.from({ length: VUS }, async () => {
      while (performance.now() < end) samples.push(await streamOnce(measured));
    }),
  );
  return samples;
}

function pct(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}
const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

console.log(
  `load test ${runId}: ${VUS} streams, ${SCENARIO}, ${opt.model}, warm-up ${WARMUP_S} s, measured ${DURATION_S} s`,
);
if (WARMUP_S > 0) await phase(WARMUP_S, false);
const t0 = performance.now();
const samples = await phase(DURATION_S, true);
const elapsedS = (performance.now() - t0) / 1000;
const ok = samples.filter((s) => s.ok);

// Traces reach Postgres asynchronously (gateway -> Redis -> trace worker): wait for them.
const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'load-test' });
let traced = 0;
try {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM obs.traces WHERE session_id = $1 AND created_at > now() - interval '1 day'`,
      [session],
    );
    traced = rows[0]!.n;
    if (traced >= samples.length) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const { rows } = await pool.query<{
    p50: number | null;
    p95: number | null;
    p99: number | null;
    max: number | null;
    n: number;
  }>(
    `SELECT percentile_cont(0.5)  WITHIN GROUP (ORDER BY overhead_ms) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY overhead_ms) AS p99,
            max(overhead_ms) AS max, count(overhead_ms)::int AS n
       FROM obs.traces
      WHERE session_id = $1 AND status = 'success' AND created_at > now() - interval '1 day'`,
    [session],
  );
  const o = rows[0]!;
  const failed = samples.length - ok.length;
  const pass = o.p95 !== null && o.p95 < P95_LIMIT_MS && failed === 0;

  const report = {
    run: runId,
    session,
    scenario: SCENARIO,
    model: opt.model,
    vus: VUS,
    duration_s: Math.round(elapsedS),
    requests: samples.length,
    failed,
    statuses: Object.fromEntries(
      [...new Set(samples.map((s) => s.status))].map((st) => [
        st,
        samples.filter((s) => s.status === st).length,
      ]),
    ),
    requests_per_s: r1(samples.length / elapsedS),
    gateway_overhead_ms: {
      p50: r1(o.p50),
      p95: r1(o.p95),
      p99: r1(o.p99),
      max: r1(o.max),
      traces: o.n,
    },
    client_ttft_ms: {
      p50: r1(
        pct(
          ok.map((s) => s.ttftMs ?? 0),
          50,
        ),
      ),
      p95: r1(
        pct(
          ok.map((s) => s.ttftMs ?? 0),
          95,
        ),
      ),
    },
    client_total_ms: {
      p50: r1(
        pct(
          ok.map((s) => s.totalMs),
          50,
        ),
      ),
      p95: r1(
        pct(
          ok.map((s) => s.totalMs),
          95,
        ),
      ),
    },
    traced: `${traced}/${samples.length}`,
    machine: {
      cpus: availableParallelism(),
      cpu: cpus()[0]?.model,
      memory_gb: Math.round(totalmem() / 2 ** 30),
    },
    threshold: `gateway overhead p95 < ${P95_LIMIT_MS} ms and no failed request`,
    pass,
  };
  console.log(JSON.stringify(report, null, 2));
  if (opt.out) writeFileSync(opt.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exitCode = pass ? 0 : 1;
} finally {
  await pool.end();
}
