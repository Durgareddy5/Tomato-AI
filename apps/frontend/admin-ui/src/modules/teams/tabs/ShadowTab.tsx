import { useQuery } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '@/api/client';
import { keys } from '@/api/queries';
import { useScope } from '@/app/scope';
import { RelativeTime } from '@/components/domain/time';
import { WindowPicker } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { Callout, EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { formatInr, formatMs, formatPercent, shortId } from '@/utils/format';

interface ShadowSummary {
  route: string | null;
  candidate: { provider: string; model: string };
  served_models: string[];
  n: number;
  errors: number;
  error_rate: number | null;
  agreement: { avg: number | null; p50: number | null };
  latency_ms: {
    served_avg: number | null;
    candidate_avg: number | null;
    candidate_p95: number | null;
  };
  cost_inr: { served: string | null; candidate: string | null };
}
interface ShadowCall {
  request_id: string;
  route: string | null;
  served_model: string;
  candidate_model: string;
  status: 'ok' | 'error';
  error: string | null;
  latency_ms: number | null;
  served_latency_ms: number | null;
  cost_inr: string | null;
  agreement: number | null;
  agreement_kind: 'json' | 'text' | 'tools' | null;
  created_at: string;
}

const KIND: Record<string, string> = {
  json: 'JSON fields',
  text: 'word overlap',
  tools: 'tool calls',
};

/** Shadow traffic (§11.3): how each candidate compares with what the team was served. */
export function ShadowTab({ teamId }: { teamId: string }) {
  const { window, search } = useScope();
  const shadow = useQuery({
    queryKey: [...keys.team(teamId), 'shadow', window],
    queryFn: () =>
      api.get<{ data: ShadowSummary[]; recent: ShadowCall[] }>(
        `/teams/${teamId}/shadow?window=${window}`,
      ),
    refetchInterval: 30_000,
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <Callout tone="info" icon={<Copy />} title="Shadow traffic" className="sm:max-w-2xl">
          A routing policy can name a candidate model that gets a copy of a share of its requests
          after each answer. The copy is compared, never shown to anyone or executed, and its cost
          is the platform's, not this team's. Set it in the Routing tab.
        </Callout>
        <WindowPicker />
      </div>

      {shadow.isPending ? (
        <Card>
          <SkeletonRows rows={4} />
        </Card>
      ) : shadow.error ? (
        <Card>
          <ErrorState error={shadow.error} onRetry={() => void shadow.refetch()} />
        </Card>
      ) : shadow.data.data.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Copy />}
            title="No shadow calls in this window"
            description={
              <>
                Add a candidate to a policy in{' '}
                <Link
                  className="text-primary hover:underline"
                  to={`/teams/${teamId}/routing${search}`}
                >
                  Routing
                </Link>
                . Gateways run shadow traffic only where ENABLE_SHADOW_TRAFFIC is on.
              </>
            }
          />
        </Card>
      ) : (
        <>
          <Card className="overflow-hidden">
            <CardHeader
              title="Candidates"
              description="Agreement: 1 means the same answer. JSON is compared field by field, tool calls by name and arguments, text by word overlap (a paraphrase scores lower than it deserves)."
            />
            <Table>
              <THead>
                <tr>
                  <TH>Route</TH>
                  <TH>Candidate</TH>
                  <TH align="right">Calls</TH>
                  <TH align="right">Errors</TH>
                  <TH align="right">Agreement avg</TH>
                  <TH align="right">p50</TH>
                  <TH align="right">Latency served → candidate</TH>
                  <TH align="right">Candidate p95</TH>
                  <TH align="right">Cost served → candidate</TH>
                </tr>
              </THead>
              <tbody>
                {shadow.data.data.map((r) => (
                  <TR key={`${r.route ?? ''}\u0000${r.candidate.model}`}>
                    <TD className="font-mono text-xs">
                      {r.route ?? <span className="text-muted">default</span>}
                    </TD>
                    <TD>
                      <span className="text-[13px]">{r.candidate.model}</span>
                      <span
                        className="ml-1.5 text-xs text-muted"
                        title={`Served by ${r.served_models.join(', ')}`}
                      >
                        vs {r.served_models.join(', ')}
                      </span>
                    </TD>
                    <TD align="right">{r.n}</TD>
                    <TD
                      align="right"
                      className={r.errors > 0 ? 'text-danger-foreground' : 'text-muted'}
                    >
                      {r.errors}
                    </TD>
                    <TD align="right" className="font-medium">
                      {formatPercent(r.agreement.avg)}
                    </TD>
                    <TD align="right" className="text-muted">
                      {formatPercent(r.agreement.p50)}
                    </TD>
                    <TD align="right">
                      {formatMs(r.latency_ms.served_avg)} → {formatMs(r.latency_ms.candidate_avg)}
                    </TD>
                    <TD align="right" className="text-muted">
                      {formatMs(r.latency_ms.candidate_p95)}
                    </TD>
                    <TD align="right">
                      {r.cost_inr.served === null ? '—' : formatInr(r.cost_inr.served)} →{' '}
                      {r.cost_inr.candidate === null ? '—' : formatInr(r.cost_inr.candidate)}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader
              title="Latest shadow calls"
              description="The 50 most recent in this window. Each row is the candidate's result; the link opens the served request's trace (shadow calls have no trace of their own)."
            />
            <Table>
              <THead>
                <tr>
                  <TH>When</TH>
                  <TH>Route</TH>
                  <TH>Served → candidate</TH>
                  <TH>Result</TH>
                  <TH align="right">Agreement</TH>
                  <TH align="right">Latency</TH>
                  <TH align="right">Cost</TH>
                  <TH>Served request</TH>
                </tr>
              </THead>
              <tbody>
                {shadow.data.recent.map((c) => (
                  <TR key={c.request_id}>
                    <TD className="text-muted">
                      <RelativeTime iso={c.created_at} />
                    </TD>
                    <TD className="font-mono text-xs">
                      {c.route ?? <span className="text-muted">default</span>}
                    </TD>
                    <TD className="text-xs">
                      {c.served_model} <span className="text-muted">→</span> {c.candidate_model}
                    </TD>
                    <TD>
                      {c.status === 'ok' ? (
                        <Badge tone="success">Answered</Badge>
                      ) : (
                        <Badge tone="danger">{c.error ?? 'error'}</Badge>
                      )}
                    </TD>
                    <TD align="right" title={c.agreement_kind ? KIND[c.agreement_kind] : undefined}>
                      {formatPercent(c.agreement)}
                    </TD>
                    <TD align="right">{formatMs(c.latency_ms)}</TD>
                    <TD align="right" className="text-muted">
                      {c.cost_inr === null ? '—' : formatInr(c.cost_inr)}
                    </TD>
                    <TD>
                      <Link
                        to={`/traces/${encodeURIComponent(c.request_id)}${search}`}
                        className="font-mono text-[12px] text-primary hover:underline"
                        title="The served request's trace"
                      >
                        {shortId(c.request_id)}
                      </Link>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}
