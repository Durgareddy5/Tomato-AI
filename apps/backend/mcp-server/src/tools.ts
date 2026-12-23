import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { TRACE_STATUSES } from '@tomato/core';
import { z } from 'zod';
import { ControlPlaneError, type ControlPlaneApi } from './control-plane-client';

/**
 * The platform as MCP tools (§18). Each tool is a control-plane call, so an
 * assistant can never see or do more than the identity it runs as: the
 * control plane checks the role on every request and audits every change.
 *
 * Answers are JSON text with only the fields a question needs (a model reads
 * them), never secrets: keys appear by public prefix only, as in the API.
 * The two write tools do nothing until called again with confirm: true; the
 * first call returns what would change. With readOnly they are not
 * registered at all.
 */

const WINDOW = z.enum(['15m', '1h', '24h', '7d']).default('24h').describe('Time window ending now');
const TEAM = z.string().min(1).max(200).describe('Team name or id');

interface Team {
  id: string;
  name: string;
  status: string;
}

const json = (data: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});

/** A refusal or failure the assistant can explain to the person, never a crash. */
function failure(error: unknown): CallToolResult {
  const text =
    error instanceof ControlPlaneError
      ? error.status === 403
        ? `Not allowed for this identity (${error.code ?? 'forbidden'}): ${error.message}`
        : `${error.message}${error.code ? ` (${error.code})` : ''}`
      : error instanceof Error && error.name === 'TimeoutError'
        ? 'The control plane did not answer in time.'
        : `The control plane could not be reached: ${(error as Error).message}`;
  return { content: [{ type: 'text', text }], isError: true };
}

const safe =
  <A>(fn: (args: A) => Promise<CallToolResult>) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (error) {
      return failure(error);
    }
  };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerTools(
  server: McpServer,
  api: ControlPlaneApi,
  opts: { readOnly?: boolean } = {},
): void {
  /** A team by id or name, among the teams this identity can see. */
  async function teamOf(input: string): Promise<Team> {
    const { data } = await api.get<{ data: Team[] }>('/teams');
    const wanted = input.trim().toLowerCase();
    const found = data.find((t) =>
      UUID.test(input) ? t.id === input : t.name.toLowerCase() === wanted,
    );
    if (!found) {
      const names = data.slice(0, 20).map((t) => t.name);
      throw new ControlPlaneError(
        404,
        'team_not_found',
        `No team "${input}" visible to this identity. Teams: ${names.join(', ') || 'none'}.`,
      );
    }
    return found;
  }
  const t = (team: Team) => `/teams/${team.id}`;
  const p = (name: string) => encodeURIComponent(name);

  // ------------------------------------------------------------------ read

  server.registerTool(
    'list_teams',
    {
      title: 'List teams',
      description: 'The teams this identity can see, with their status.',
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const { data } = await api.get<{ data: Team[] }>('/teams');
      return json(data.map((x) => ({ id: x.id, name: x.name, status: x.status })));
    }),
  );

  server.registerTool(
    'top_spending_teams',
    {
      title: 'Top spending teams',
      description:
        'Teams ranked by ₹ spent in the window, from the usage ledger (the bill). Platform admins only. "Platform account (shadow traffic)" is the platform\'s own shadow-traffic cost.',
      inputSchema: { window: WINDOW, limit: z.number().int().min(1).max(50).default(10) },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ window, limit }) => {
      const r = await api.get<{
        window: unknown;
        total: { cost_inr: string; requests: number };
        data: Array<{
          team_id: string | null;
          team_name?: string | null;
          cost_inr: string;
          requests: number;
        }>;
      }>('/analytics/spend', { window, group_by: 'team' });
      const ranked = [...r.data]
        .sort((a, b) => Number(b.cost_inr) - Number(a.cost_inr))
        .slice(0, limit)
        .map((g) => ({
          team:
            g.team_id === null ? 'Platform account (shadow traffic)' : (g.team_name ?? g.team_id),
          team_id: g.team_id,
          cost_inr: g.cost_inr,
          requests: g.requests,
        }));
      return json({ window: r.window, total: r.total, teams: ranked });
    }),
  );

  server.registerTool(
    'team_usage',
    {
      title: 'Team usage',
      description:
        "One team's traffic, errors, latency and spend in the window, plus its spend this IST day and month against its budget.",
      inputSchema: { team: TEAM, window: WINDOW },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ team, window }) => {
      const tm = await teamOf(team);
      const [metrics, spend, budgets] = await Promise.all([
        api.get<{ window: unknown; data: unknown[] }>('/analytics/metrics', {
          window,
          team_id: tm.id,
        }),
        api.get<{ total: unknown; data: unknown[] }>('/analytics/spend', {
          window,
          team_id: tm.id,
          group_by: 'model',
        }),
        api.get<{ data: unknown[]; usage: unknown }>(`${t(tm)}/budgets`),
      ]);
      return json({
        team: { id: tm.id, name: tm.name, status: tm.status },
        window: metrics.window,
        traffic: metrics.data[0] ?? null,
        spend: { total: spend.total, by_model: spend.data },
        budgets: { limits: budgets.data, spent: budgets.usage },
      });
    }),
  );

  server.registerTool(
    'provider_health',
    {
      title: 'Provider health',
      description:
        "Each model's circuit breaker right now, and its real error rate and latency in the window (calls that reached the provider; chaos tests excluded). A team member must name one of their teams.",
      inputSchema: { window: WINDOW.default('1h'), team: TEAM.optional() },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ window, team }) => {
      const teamId = team ? (await teamOf(team)).id : undefined;
      const [live, health] = await Promise.all([
        api.get<{ redis: string; data: Array<Record<string, unknown>> }>('/providers/live'),
        api.get<{ window: unknown; data: unknown[] }>('/analytics/providers', {
          window,
          team_id: teamId,
        }),
      ]);
      return json({
        breakers: {
          redis: live.redis,
          models: live.data
            .filter((m) => m.configured)
            .map((m) => ({
              provider: m.provider,
              model: m.model,
              state: m.state,
              consecutive_failures: m.consecutive_failures,
              rate_limited_for_ms: m.rate_limited_for_ms,
            })),
        },
        window: health.window,
        calls: health.data,
      });
    }),
  );

  server.registerTool(
    'search_traces',
    {
      title: 'Search requests',
      description:
        'Gateway requests, newest first, with status, model, latency and cost. Use get_trace for one request in full. A team member must name one of their teams.',
      inputSchema: {
        team: TEAM.optional(),
        window: WINDOW.default('1h'),
        status: z.enum(TRACE_STATUSES).optional().describe('Only requests that ended this way'),
        provider: z.string().max(32).optional(),
        model: z.string().max(200).optional(),
        route: z.string().max(64).optional(),
        min_latency_ms: z.number().min(0).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ team, ...q }) => {
      const teamId = team ? (await teamOf(team)).id : undefined;
      const r = await api.get<{ data: Array<Record<string, unknown>>; next_cursor: string | null }>(
        '/traces',
        { ...q, team_id: teamId },
      );
      return json({
        count: r.data.length,
        more: r.next_cursor !== null,
        requests: r.data.map((x) => ({
          request_id: x.request_id,
          at: x.created_at,
          status: x.status,
          http_status: x.http_status,
          error_code: x.error_code,
          route: x.route,
          model: x.model,
          provider: x.provider,
          fallback_used: x.fallback_used,
          latency_ms: x.latency_ms,
          ttft_ms: x.ttft_ms,
          overhead_ms: x.overhead_ms,
          cost_inr: x.cost_inr,
        })),
      });
    }),
  );

  server.registerTool(
    'get_trace',
    {
      title: 'Explain one request',
      description:
        'One gateway request in full: why it was routed where it was, every provider attempt, guardrails, cache, prompt, timings, cost, and the other requests and agent steps of the same trace.',
      inputSchema: { request_id: z.string().regex(/^[\w.:-]{1,128}$/) },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ request_id }) => {
      const r = await api.get<{
        trace: Record<string, unknown>;
        attempts: unknown[];
        trace_requests: Array<Record<string, unknown>>;
        spans: Array<Record<string, unknown>>;
      }>(`/traces/${encodeURIComponent(request_id)}`);
      return json({
        request: r.trace,
        attempts: r.attempts,
        same_trace: r.trace_requests
          .filter((x) => x.request_id !== request_id)
          .map((x) => ({
            request_id: x.request_id,
            status: x.status,
            model: x.model,
            latency_ms: x.latency_ms,
          })),
        agent_steps: r.spans.map((s) => ({
          name: s.name,
          status: s.status,
          duration_ms: s.duration_ms,
          attrs: s.attrs,
        })),
      });
    }),
  );

  server.registerTool(
    'get_prompt',
    {
      title: 'Get a prompt',
      description:
        'A registry prompt: which version each label (production, staging…) serves, its versions and recent promotions, and the template of one label (default production) or version.',
      inputSchema: {
        team: TEAM,
        name: z.string().min(1).max(64),
        label: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe("Show this label's template (default production)"),
        version: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Show this version instead of a label'),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ team, name, label, version }) => {
      const tm = await teamOf(team);
      const d = await api.get<{
        prompt: { name: string; description: string | null; labels: Record<string, number> };
        versions: Array<{ version: number; message: string; created_at: string }>;
        promotions: unknown[];
      }>(`${t(tm)}/prompts/${p(name)}`);
      const wanted = label ?? 'production';
      const shown = version ?? d.prompt.labels[wanted] ?? d.versions[0]?.version;
      const detail =
        shown === undefined
          ? null
          : (
              await api.get<{ version: Record<string, unknown> }>(
                `${t(tm)}/prompts/${p(name)}/versions/${shown}`,
              )
            ).version;
      return json({
        prompt: d.prompt,
        versions: d.versions,
        recent_promotions: d.promotions.slice(0, 5),
        shown: detail && {
          because: version
            ? 'version asked for'
            : d.prompt.labels[wanted]
              ? `label ${wanted}`
              : 'latest version',
          ...detail,
        },
      });
    }),
  );

  server.registerTool(
    'list_eval_runs',
    {
      title: 'List eval runs',
      description:
        "A team's recent eval runs (newest first): prompt, versions, models, dataset, status.",
      inputSchema: { team: TEAM, limit: z.number().int().min(1).max(50).default(10) },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ team, limit }) => {
      const tm = await teamOf(team);
      const { data } = await api.get<{ data: unknown[] }>(`${t(tm)}/evals/runs`);
      return json(data.slice(0, limit));
    }),
  );

  server.registerTool(
    'compare_eval_runs',
    {
      title: 'Compare eval runs',
      description:
        "For each run: every (prompt version × model) with accuracy and its 95% interval, errors, valid JSON rate, latency and cost. is_best marks the leader; within_noise means its interval overlaps the leader's, so the data cannot tell them apart.",
      inputSchema: { team: TEAM, run_ids: z.array(z.uuid()).min(1).max(5) },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ team, run_ids }) => {
      const tm = await teamOf(team);
      const runs = await Promise.all(
        run_ids.map((id) =>
          api.get<{ run: Record<string, unknown>; comparison: unknown[] }>(
            `${t(tm)}/evals/runs/${id}`,
          ),
        ),
      );
      return json(
        runs.map((r) => ({
          run: {
            id: r.run.id,
            status: r.run.status,
            prompt: r.run.prompt,
            dataset: r.run.dataset,
            dataset_version: r.run.dataset_version,
            progress: r.run.progress,
            created_at: r.run.created_at,
          },
          comparison: r.comparison,
        })),
      );
    }),
  );

  // ------------------------------------------------------------------ write
  if (opts.readOnly) return;

  server.registerTool(
    'run_eval',
    {
      title: 'Start an eval run',
      description:
        'Starts an eval run: each prompt version × model on a dataset, through the gateway (charged to the eval team). Without confirm: true it only checks and shows what would run. Needs a team owner or a platform admin.',
      inputSchema: {
        team: TEAM,
        prompt: z.string().min(1).max(64),
        versions: z.array(z.number().int().min(1)).min(1).max(4),
        models: z.array(z.string().min(1).max(200)).min(1).max(4),
        dataset: z.string().min(1).max(64),
        dataset_version: z.number().int().min(1).optional().describe('Default: the latest'),
        confirm: z.boolean().default(false).describe('true to start it; otherwise a preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    safe(async ({ team, confirm, ...body }) => {
      const tm = await teamOf(team);
      if (!confirm) {
        const ds = await api.get<{
          dataset: { name: string };
          versions: Array<{ version: number; case_count: number }>;
        }>(`${t(tm)}/datasets/${p(body.dataset)}`);
        const v = body.dataset_version
          ? ds.versions.find((x) => x.version === body.dataset_version)
          : ds.versions.reduce<(typeof ds.versions)[number] | undefined>(
              (m, x) => (!m || x.version > m.version ? x : m),
              undefined,
            );
        if (!v)
          throw new ControlPlaneError(
            404,
            'dataset_version_not_found',
            'That dataset version does not exist.',
          );
        return json({
          preview: true,
          would_start: { team: tm.name, ...body, dataset_version: v.version },
          calls: v.case_count * body.versions.length * body.models.length,
          note: 'Nothing started. Ask the person to confirm, then call again with confirm: true.',
        });
      }
      const { run } = await api.post<{ run: unknown }>(`${t(tm)}/evals/runs`, body);
      return json({ started: true, run });
    }),
  );

  server.registerTool(
    'promote_prompt',
    {
      title: 'Promote or roll back a prompt',
      description:
        'Points a label (e.g. production) at a version: gateways serve it within seconds. Recorded with the reason in the label history and the audit log. Without confirm: true it only shows the change. Needs a team owner or a platform admin.',
      inputSchema: {
        team: TEAM,
        prompt: z.string().min(1).max(64),
        label: z.string().min(1).max(32).default('production'),
        version: z.number().int().min(1),
        reason: z.string().trim().min(1).max(500),
        eval_run_id: z.uuid().optional().describe('The eval run this decision is based on'),
        confirm: z
          .boolean()
          .default(false)
          .describe('true to make the change; otherwise a preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    safe(async ({ team, prompt, label, version, reason, eval_run_id, confirm }) => {
      const tm = await teamOf(team);
      const d = await api.get<{
        prompt: { labels: Record<string, number> };
        versions: Array<{ version: number }>;
      }>(`${t(tm)}/prompts/${p(prompt)}`);
      if (!d.versions.some((v) => v.version === version)) {
        throw new ControlPlaneError(
          404,
          'prompt_version_not_found',
          `${prompt} has no version ${version}.`,
        );
      }
      const current = d.prompt.labels[label] ?? null;
      if (!confirm) {
        return json({
          preview: true,
          change: {
            team: tm.name,
            prompt,
            label,
            from_version: current,
            to_version: version,
            reason,
          },
          kind:
            current === null
              ? 'new label'
              : version < current
                ? 'rollback'
                : version === current
                  ? 'no change'
                  : 'promotion',
          note: 'Nothing changed. Ask the person to confirm, then call again with confirm: true.',
        });
      }
      const r = await api.put<unknown>(`${t(tm)}/prompts/${p(prompt)}/labels/${p(label)}`, {
        version,
        reason,
        ...(eval_run_id && { eval_run_id }),
      });
      return json({ done: true, result: r });
    }),
  );
}
