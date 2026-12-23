import { ArrowUpRight, FlaskConical, GitCommitHorizontal, Plus, Rocket } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ApiError } from '@/api/client';
import type { PromptDetail, PromptVersion } from '@/api/types';
import { useScope } from '@/app/scope';
import { TeamRequired } from '@/components/domain/team-required';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { PageSpinner } from '@/components/ui/spinner';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAccess } from '@/modules/auth/useMe';
import { cn } from '@/utils/cn';
import { diffLines } from '@/utils/diff';
import { formatDateTime } from '@/utils/format';
import { usePrompt, usePromptVersion } from './api';
import { NewVersionDialog } from './NewVersionDialog';
import { PromoteDialog } from './PromoteDialog';

export function PromptDetailPage() {
  const { name = '' } = useParams();
  const scope = useScope();
  const access = useAccess();
  const [params, setParams] = useSearchParams();
  const prompt = usePrompt(scope.teamId, name);
  const [newVersion, setNewVersion] = useState(false);
  const [promote, setPromote] = useState<{ label?: string; version?: number } | null>(null);

  const crumbs = [{ label: 'Prompts', to: '/prompts' }, { label: name }];
  if (scope.teamId === null) {
    return (
      <>
        <PageHeader title={name} breadcrumbs={crumbs} />
        <TeamRequired what="Prompts" />
      </>
    );
  }
  if (prompt.isPending) {
    return (
      <>
        <PageHeader title={name} breadcrumbs={crumbs} />
        <PageSpinner />
      </>
    );
  }
  if (prompt.error) {
    const missing = prompt.error instanceof ApiError && prompt.error.status === 404;
    return (
      <>
        <PageHeader title={name} breadcrumbs={crumbs} />
        <Card>
          {missing ? (
            <EmptyState
              title="No prompt with this name in this team"
              action={
                <Button size="sm" asChild>
                  <Link to={`/prompts${scope.search}`}>All prompts</Link>
                </Button>
              }
            />
          ) : (
            <ErrorState error={prompt.error} onRetry={() => void prompt.refetch()} />
          )}
        </Card>
      </>
    );
  }

  const d = prompt.data;
  const latest = d.versions.reduce((m, v) => Math.max(m, v.version), 0);
  const requested = Number(params.get('version'));
  const selected =
    Number.isInteger(requested) && d.versions.some((v) => v.version === requested)
      ? requested
      : latest || null;
  const canManage = access.can(scope.teamId, 'manage');
  const select = (v: number) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('version', String(v));
        return next;
      },
      { replace: true },
    );

  return (
    <>
      <PageHeader
        documentTitle={d.prompt.name}
        breadcrumbs={crumbs}
        title={<span className="font-mono">{d.prompt.name}</span>}
        description={d.prompt.description || undefined}
        actions={
          canManage && (
            <>
              <Button onClick={() => setNewVersion(true)}>
                <Plus /> New version
              </Button>
              {latest > 0 && (
                <Button
                  variant="primary"
                  onClick={() => setPromote({ version: selected ?? latest })}
                >
                  <Rocket /> Promote
                </Button>
              )}
            </>
          )
        }
      />

      <LabelStrip
        d={d}
        onMove={canManage ? (label, version) => setPromote({ label, version }) : undefined}
      />

      {latest === 0 ? (
        <Card>
          <EmptyState
            icon={<GitCommitHorizontal />}
            title="No versions yet"
            description="Add the first version of the template. Nothing is served until a label points at a version."
            action={
              canManage && (
                <Button size="sm" variant="primary" onClick={() => setNewVersion(true)}>
                  <Plus /> First version
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <Card className="h-fit overflow-hidden">
            <CardHeader title="Versions" description="Immutable; newest first" />
            <ol className="scrollbar-thin max-h-[32rem] overflow-y-auto">
              {[...d.versions]
                .sort((a, b) => b.version - a.version)
                .map((v) => {
                  const labels = Object.entries(d.prompt.labels).filter(([, n]) => n === v.version);
                  return (
                    <li key={v.version}>
                      <button
                        type="button"
                        onClick={() => select(v.version)}
                        aria-current={v.version === selected}
                        className={cn(
                          'flex w-full flex-col gap-1 border-b border-border px-4 py-2.5 text-left last:border-b-0',
                          v.version === selected
                            ? 'bg-primary-soft/50'
                            : 'hover:bg-surface-hover/60',
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <span className="font-mono text-[13px] font-semibold">v{v.version}</span>
                          {labels.map(([l]) => (
                            <Badge key={l} tone={l === 'production' ? 'success' : 'info'}>
                              {l}
                            </Badge>
                          ))}
                        </span>
                        <span className="line-clamp-2 text-xs text-foreground">{v.message}</span>
                        <span className="text-[11px] text-muted">
                          {v.author_name ?? v.author} · <RelativeTime iso={v.created_at} />
                        </span>
                      </button>
                    </li>
                  );
                })}
            </ol>
          </Card>
          {selected !== null && (
            <VersionPanel
              key={selected}
              teamId={scope.teamId}
              d={d}
              version={selected}
              latest={latest}
              search={scope.search}
            />
          )}
        </div>
      )}

      <NewVersionDialog
        teamId={scope.teamId}
        name={d.prompt.name}
        open={newVersion}
        onOpenChange={setNewVersion}
        basedOn={latest || null}
        onCreated={(v) => select(v)}
      />
      {promote && (
        <PromoteDialog
          teamId={scope.teamId}
          d={d}
          initialLabel={promote.label}
          initialVersion={promote.version ?? latest}
          onClose={() => setPromote(null)}
        />
      )}
    </>
  );
}

function LabelStrip({
  d,
  onMove,
}: {
  d: PromptDetail;
  onMove?: (label: string, version: number) => void;
}) {
  const labels = Object.entries(d.prompt.labels).sort(([a], [b]) =>
    a === 'production' ? -1 : b === 'production' ? 1 : a.localeCompare(b),
  );
  if (labels.length === 0) return null;
  return (
    <div className="mb-4 flex flex-wrap gap-3">
      {labels.map(([label, version]) => {
        const last = d.promotions.find((p) => p.label === label);
        return (
          <Card
            key={label}
            className="flex min-w-56 flex-1 items-center justify-between gap-3 px-4 py-3 sm:flex-none"
          >
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-[13px]">
                <Badge tone={label === 'production' ? 'success' : 'info'}>{label}</Badge>
                <span className="font-mono font-semibold">v{version}</span>
              </p>
              {last && (
                <p className="mt-1 truncate text-xs text-muted" title={last.reason}>
                  {last.actor_name ?? last.actor} · <RelativeTime iso={last.at} />
                </p>
              )}
            </div>
            {onMove && (
              <Button size="xs" variant="ghost" onClick={() => onMove(label, version)}>
                Move
              </Button>
            )}
          </Card>
        );
      })}
    </div>
  );
}

function VersionPanel({
  teamId,
  d,
  version,
  latest,
  search,
}: {
  teamId: string;
  d: PromptDetail;
  version: number;
  latest: number;
  search: string;
}) {
  const v = usePromptVersion(teamId, d.prompt.name, version);
  const [compareTo, setCompareTo] = useState<number>(
    version > 1 ? version - 1 : Math.min(latest, version + 1),
  );
  const other = usePromptVersion(teamId, d.prompt.name, compareTo !== version ? compareTo : null);
  const summary = d.versions.find((x) => x.version === version);

  return (
    <Card className="min-w-0">
      <CardHeader
        title={`Version ${version}`}
        description={
          summary ? `${summary.message} · ${formatDateTime(summary.created_at)}` : undefined
        }
      />
      <CardBody>
        {v.isPending ? (
          <SkeletonRows rows={6} className="p-0" />
        ) : v.error ? (
          <ErrorState error={v.error} onRetry={() => void v.refetch()} />
        ) : (
          <Tabs defaultValue="template">
            <TabsList aria-label="Version details" className="mb-4">
              <TabsTrigger value="template">Template</TabsTrigger>
              <TabsTrigger value="variables">Variables ({v.data.variables.length})</TabsTrigger>
              <TabsTrigger value="config">Settings</TabsTrigger>
              <TabsTrigger value="compare" disabled={d.versions.length < 2}>
                Compare
              </TabsTrigger>
              <TabsTrigger value="history">Label history</TabsTrigger>
            </TabsList>
            <TabsContent value="template">
              <Template text={v.data.template} />
            </TabsContent>
            <TabsContent value="variables">
              <Variables v={v.data} />
            </TabsContent>
            <TabsContent value="config">
              {Object.keys(v.data.config).length === 0 ? (
                <p className="text-[13px] text-muted">
                  No recommended settings: the request’s own values (or defaults) apply.
                </p>
              ) : (
                <>
                  <p className="mb-2 text-xs text-muted">
                    Fills only the fields a request leaves unset.
                  </p>
                  <pre className="scrollbar-thin overflow-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs leading-relaxed">
                    {JSON.stringify(v.data.config, null, 2)}
                  </pre>
                </>
              )}
            </TabsContent>
            <TabsContent value="compare">
              <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
                <span className="text-muted">Compare v{version} with</span>
                <Select
                  size="sm"
                  aria-label="Version to compare with"
                  className="w-28"
                  value={String(compareTo)}
                  onValueChange={(x) => setCompareTo(Number(x))}
                  options={d.versions
                    .filter((x) => x.version !== version)
                    .sort((a, b) => b.version - a.version)
                    .map((x) => ({ value: String(x.version), label: `v${x.version}` }))}
                />
              </div>
              {other.isPending ? (
                <SkeletonRows rows={4} className="p-0" />
              ) : other.data ? (
                <Diff
                  before={compareTo < version ? other.data.template : v.data.template}
                  after={compareTo < version ? v.data.template : other.data.template}
                  beforeLabel={`v${Math.min(compareTo, version)}`}
                  afterLabel={`v${Math.max(compareTo, version)}`}
                />
              ) : null}
            </TabsContent>
            <TabsContent value="history">
              <History d={d} search={search} />
            </TabsContent>
          </Tabs>
        )}
      </CardBody>
    </Card>
  );
}

/** The template with its {{placeholders}} picked out. */
function Template({ text }: { text: string }) {
  const parts = text.split(/(\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\})/g);
  return (
    <pre className="scrollbar-thin max-h-[32rem] overflow-auto rounded-lg border border-border bg-surface-2 p-4 font-mono text-[12.5px] leading-relaxed break-words whitespace-pre-wrap">
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded bg-info-soft px-0.5 text-info-foreground">
            {p}
          </mark>
        ) : (
          p
        ),
      )}
    </pre>
  );
}

function Variables({ v }: { v: PromptVersion }) {
  if (v.variables.length === 0) {
    return <p className="text-[13px] text-muted">This version takes no variables.</p>;
  }
  return (
    <Table>
      <THead>
        <tr>
          <TH>Name</TH>
          <TH>Type</TH>
          <TH>Required</TH>
          <TH>Description</TH>
        </tr>
      </THead>
      <tbody>
        {v.variables.map((x) => (
          <TR key={x.name}>
            <TD className="font-mono text-xs">{x.name}</TD>
            <TD>{x.type}</TD>
            <TD>{x.required ? 'Yes' : 'No'}</TD>
            <TD className="whitespace-normal text-muted">{x.description ?? '—'}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function Diff({
  before,
  after,
  beforeLabel,
  afterLabel,
}: {
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
}) {
  const lines = diffLines(before, after);
  const added = lines.filter((l) => l.kind === 'added').length;
  const removed = lines.filter((l) => l.kind === 'removed').length;
  return (
    <div>
      <p className="mb-2 text-xs text-muted">
        {beforeLabel} → {afterLabel}: <span className="text-success-foreground">+{added}</span>{' '}
        <span className="text-danger-foreground">−{removed}</span> lines
      </p>
      <div className="scrollbar-thin max-h-[32rem] overflow-auto rounded-lg border border-border font-mono text-[12px] leading-relaxed">
        {added + removed === 0 ? (
          <p className="p-4 font-sans text-[13px] text-muted">The templates are identical.</p>
        ) : (
          <table className="w-full border-collapse">
            <tbody>
              {lines.map((l, i) => (
                <tr
                  key={i}
                  className={
                    l.kind === 'added'
                      ? 'bg-success-soft'
                      : l.kind === 'removed'
                        ? 'bg-danger-soft'
                        : undefined
                  }
                >
                  <td className="w-10 px-2 text-right text-subtle select-none">
                    {'a' in l ? l.a : ''}
                  </td>
                  <td className="w-10 px-2 text-right text-subtle select-none">
                    {'b' in l ? l.b : ''}
                  </td>
                  <td className="w-5 text-center select-none" aria-hidden>
                    {l.kind === 'added' ? '+' : l.kind === 'removed' ? '−' : ''}
                  </td>
                  <td className="px-2 break-words whitespace-pre-wrap">
                    <span className="sr-only">
                      {l.kind === 'added' ? 'Added: ' : l.kind === 'removed' ? 'Removed: ' : ''}
                    </span>
                    {l.text || ' '}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function History({ d, search }: { d: PromptDetail; search: string }) {
  if (d.promotions.length === 0)
    return <p className="text-[13px] text-muted">No label has been moved yet.</p>;
  return (
    <ol className="flex flex-col gap-3">
      {d.promotions.map((p, i) => (
        <li key={i} className="rounded-lg border border-border p-3">
          <p className="flex flex-wrap items-center gap-2 text-[13px]">
            <Badge tone={p.label === 'production' ? 'success' : 'info'}>{p.label}</Badge>
            <span className="font-mono">
              {p.from_version === null ? 'new' : `v${p.from_version}`} → v{p.to_version}
            </span>
            {p.from_version !== null && p.to_version < p.from_version && (
              <Badge tone="warning">Rollback</Badge>
            )}
          </p>
          <p className="mt-1.5 text-[13px]">{p.reason}</p>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted">
            {p.actor_name ?? p.actor} · <RelativeTime iso={p.at} />
            {p.eval_run_id && (
              <Link
                to={`/evals/runs/${p.eval_run_id}${search}`}
                className="inline-flex items-center gap-0.5 text-foreground hover:underline"
              >
                <FlaskConical className="size-3" /> Based on eval run{' '}
                <ArrowUpRight className="size-3" />
              </Link>
            )}
          </p>
        </li>
      ))}
    </ol>
  );
}
