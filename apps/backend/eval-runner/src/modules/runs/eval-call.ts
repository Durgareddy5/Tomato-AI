import { renderTemplate, variableProblems, type ModelOutput } from '@tomato/core';
import type { GatewayReply } from './gateway-client';
import type { ClaimedRun, RunCase, RunPromptVersion } from './run-store';

/**
 * Builds the request of one cell (§11.2): the EXACT prompt version, rendered
 * here (not by label in the gateway: a label can move during a run), with
 * the case's conversation, on one explicit model.
 *
 * - temperature from the run's settings (0): the version's own temperature
 *   is not what an eval measures, and sampling noise would hide real
 *   differences between versions.
 * - The version's other config (tools, response_format, max_tokens, top_p)
 *   is applied as the gateway would apply it.
 *
 * Returns the problems instead when the case's variables do not fit the
 * version: that cell is recorded as an error without calling anyone.
 */
export function buildEvalRequest(
  run: Pick<ClaimedRun, 'id' | 'settings'>,
  version: RunPromptVersion,
  c: RunCase,
  model: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const values = c.input.variables ?? {};
  const problems = variableProblems(version.variables, values);
  if (problems.length > 0) {
    return { ok: false, error: `invalid_variables: ${problems.map((p) => p.message).join('; ')}` };
  }
  const { temperature: _ignored, ...config } = version.config;
  return {
    ok: true,
    body: {
      ...config,
      model,
      temperature: run.settings.temperature ?? 0,
      messages: [
        { role: 'system', content: renderTemplate(version.template, values) },
        ...c.input.messages,
      ],
    },
  };
}

/**
 * Headers of every eval call:
 * - X-Tomato-Fallback: off: the named model answers or the cell fails; a
 *   fallback would silently measure another model.
 * - Cache-Control: no-cache, no-store: never served from, or written to,
 *   the semantic cache.
 * - X-Tomato-Route: eval: the eval team's analytics show eval traffic apart.
 * - X-Tomato-Session-Id: the run: every call of a run is one session in the traces.
 */
export function evalHeaders(runId: string): Record<string, string> {
  return {
    'x-tomato-fallback': 'off',
    'cache-control': 'no-cache, no-store',
    'x-tomato-route': 'eval',
    'x-tomato-session-id': `eval-${runId}`,
  };
}

/** What to do with a reply. */
export type Verdict =
  | {
      kind: 'answered';
      output: ModelOutput;
      promptTokens: number | null;
      completionTokens: number | null;
    }
  /** A rate limit: wait and call again. */
  | { kind: 'retry'; waitMs: number }
  /** The cell failed (counted as an error); the run goes on. */
  | { kind: 'failed'; error: string }
  /** Nothing else can succeed (bad key, no budget left): the run stops, failed. */
  | { kind: 'fatal'; error: string };

/** Gateway 429 codes that a wait can fix. budget_exceeded is not one of them. */
const RETRYABLE_429 = new Set(['rate_limit_exceeded', 'providers_rate_limited']);
const DEFAULT_WAIT_MS = 5_000;
const MAX_WAIT_MS = 60_000;

export function judgeReply(reply: GatewayReply): Verdict {
  if (reply.status === 200) return answered(reply.body);
  const { code, message } = errorOf(reply.body);
  const what = `${reply.status} ${code ?? 'error'}${message ? `: ${message}` : ''}`;
  if (reply.status === 401 || reply.status === 403) {
    return { kind: 'fatal', error: `the eval key was refused (${what})` };
  }
  if (reply.status === 429 && code === 'budget_exceeded') {
    return { kind: 'fatal', error: `the eval team's budget is used up (${what})` };
  }
  if (reply.status === 429 && code !== null && RETRYABLE_429.has(code)) {
    return { kind: 'retry', waitMs: Math.min(MAX_WAIT_MS, reply.retryAfterMs ?? DEFAULT_WAIT_MS) };
  }
  return { kind: 'failed', error: what };
}

function answered(body: unknown): Verdict {
  const choice = (body as { choices?: Array<{ message?: Record<string, unknown> }> })?.choices?.[0];
  const message = choice?.message;
  if (!message) return { kind: 'failed', error: '200 without choices[0].message' };
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } })
    .usage;
  return {
    kind: 'answered',
    output: {
      content: typeof message.content === 'string' ? message.content : null,
      toolCalls: calls.map((c: { function?: { name?: unknown; arguments?: unknown } }) => ({
        name: String(c.function?.name ?? ''),
        arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : '',
      })),
    },
    promptTokens: count(usage?.prompt_tokens),
    completionTokens: count(usage?.completion_tokens),
  };
}

function errorOf(body: unknown): { code: string | null; message: string | null } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof error?.code === 'string' ? error.code : null,
    message: typeof error?.message === 'string' ? error.message.slice(0, 300) : null,
  };
}

const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
