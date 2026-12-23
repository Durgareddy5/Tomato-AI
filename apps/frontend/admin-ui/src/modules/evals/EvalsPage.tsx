import { Database, FlaskConical, Play, Upload } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import { useModels } from '@/api/queries';
import type { EvalRun } from '@/api/types';
import { useScope } from '@/app/scope';
import { RunStatusBadge } from '@/components/domain/status';
import { TeamRequired } from '@/components/domain/team-required';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout, EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAccess } from '@/modules/auth/useMe';
import { usePrompt, usePrompts } from '@/modules/prompts/api';
import { cn } from '@/utils/cn';
import { pluralize } from '@/utils/format';
import {
  useCreateDataset,
  useCreateDatasetVersion,
  useCreateRun,
  useDataset,
  useDatasets,
  useRuns,
} from './api';

export function EvalsPage() {
  const scope = useScope();
  const access = useAccess();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'datasets' ? 'datasets' : 'runs';
  const [starting, setStarting] = useState(false);
  const [importing, setImporting] = useState<{ name?: string } | null>(null);
  const canManage = scope.teamId !== null && access.can(scope.teamId, 'manage');

  return (
    <>
      <PageHeader
        title="Evaluations"
        description="Run prompt versions against models on a fixed dataset, and compare accuracy, cost and latency with confidence intervals."
        actions={
          canManage && (
            <>
              <Button onClick={() => setImporting({})}>
                <Upload /> Import dataset
              </Button>
              <Button variant="primary" onClick={() => setStarting(true)}>
                <Play /> New run
              </Button>
            </>
          )
        }
      />
      {scope.teamId === null ? (
        <TeamRequired what="Evaluations" />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(v) =>
            setParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                if (v === 'runs') next.delete('tab');
                else next.set('tab', v);
                return next;
              },
              { replace: true },
            )
          }
        >
          <TabsList aria-label="Evaluations" className="mb-4">
            <TabsTrigger value="runs">
              <FlaskConical /> Runs
            </TabsTrigger>
            <TabsTrigger value="datasets">
              <Database /> Datasets
            </TabsTrigger>
          </TabsList>
          <TabsContent value="runs">
            <RunsList teamId={scope.teamId} search={scope.search} />
          </TabsContent>
          <TabsContent value="datasets">
            <DatasetsList
              teamId={scope.teamId}
              canManage={canManage}
              onNewVersion={(name) => setImporting({ name })}
            />
          </TabsContent>
        </Tabs>
      )}
      {scope.teamId && starting && (
        <NewRunDialog
          teamId={scope.teamId}
          search={scope.search}
          onClose={() => setStarting(false)}
        />
      )}
      {scope.teamId && importing && (
        <ImportDialog
          teamId={scope.teamId}
          existing={importing.name}
          onClose={() => setImporting(null)}
        />
      )}
    </>
  );
}

function RunsList({ teamId, search }: { teamId: string; search: string }) {
  const runs = useRuns(teamId);
  const navigate = useNavigate();
  if (runs.isPending)
    return (
      <Card>
        <SkeletonRows rows={6} />
      </Card>
    );
  if (runs.error)
    return (
      <Card>
        <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
      </Card>
    );
  if (runs.data.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<FlaskConical />}
          title="No eval runs yet"
          description="Start one to compare prompt versions and models on a dataset before you promote."
        />
      </Card>
    );
  }
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <tr>
            <TH>Started</TH>
            <TH>Status</TH>
            <TH>Prompt</TH>
            <TH>Dataset</TH>
            <TH>Models</TH>
            <TH>Progress</TH>
          </tr>
        </THead>
        <tbody>
          {runs.data.map((r) => (
            <TR key={r.id} interactive onClick={() => navigate(`/evals/runs/${r.id}${search}`)}>
              <TD className="text-muted">
                <RelativeTime iso={r.created_at} />
              </TD>
              <TD>
                <RunStatusBadge status={r.status} />
              </TD>
              <TD>
                <span className="font-mono text-xs">{r.prompt}</span>
                <span className="ml-1.5 text-xs text-muted">
                  {r.versions.map((v) => `v${v}`).join(', ')}
                </span>
              </TD>
              <TD className="text-xs">
                {r.dataset} <span className="text-muted">v{r.dataset_version}</span>
              </TD>
              <TD className="max-w-64 truncate text-xs" title={r.models.join(', ')}>
                {r.models.join(', ')}
              </TD>
              <TD>
                <Progress run={r} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

export function Progress({ run }: { run: EvalRun }) {
  const { done, total } = run.progress;
  const ratio = total > 0 ? done / total : 0;
  return (
    <span className="flex items-center gap-2">
      <span
        className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label="Cases done"
      >
        <span
          className={cn(
            'block h-full rounded-full',
            run.status === 'failed' ? 'bg-danger' : 'bg-[var(--chart-1)]',
          )}
          style={{ width: `${ratio * 100}%` }}
        />
      </span>
      <span className="tabular text-xs text-muted">
        {done}/{total}
      </span>
    </span>
  );
}

function DatasetsList({
  teamId,
  canManage,
  onNewVersion,
}: {
  teamId: string;
  canManage: boolean;
  onNewVersion: (name: string) => void;
}) {
  const datasets = useDatasets(teamId);
  if (datasets.isPending)
    return (
      <Card>
        <SkeletonRows rows={4} />
      </Card>
    );
  if (datasets.error)
    return (
      <Card>
        <ErrorState error={datasets.error} onRetry={() => void datasets.refetch()} />
      </Card>
    );
  if (datasets.data.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<Database />}
          title="No datasets yet"
          description="Import a JSON list of cases to start."
        />
      </Card>
    );
  }
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <tr>
            <TH>Dataset</TH>
            <TH>Latest version</TH>
            <TH>Created</TH>
            {canManage && <TH className="w-32" aria-label="Actions" />}
          </tr>
        </THead>
        <tbody>
          {datasets.data.map((ds) => (
            <TR key={ds.id}>
              <TD>
                <span className="block font-mono text-xs font-medium">{ds.name}</span>
                {ds.description && (
                  <span className="block text-xs whitespace-normal text-muted">
                    {ds.description}
                  </span>
                )}
              </TD>
              <TD>
                {ds.latest_version ? (
                  <Badge>v{ds.latest_version}</Badge>
                ) : (
                  <span className="text-muted">empty</span>
                )}
              </TD>
              <TD className="text-muted">
                <RelativeTime iso={ds.created_at} />
              </TD>
              {canManage && (
                <TD>
                  <Button size="xs" onClick={() => onNewVersion(ds.name)}>
                    <Upload /> New version
                  </Button>
                </TD>
              )}
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

/** Up to 4 versions × 4 models (the server's limit). */
function NewRunDialog({
  teamId,
  search,
  onClose,
}: {
  teamId: string;
  search: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const prompts = usePrompts(teamId);
  const datasets = useDatasets(teamId);
  const models = useModels();
  const create = useCreateRun(teamId);
  const [prompt, setPrompt] = useState<string | undefined>();
  const [versions, setVersions] = useState<number[]>([]);
  const [chosenModels, setChosenModels] = useState<string[]>([]);
  const [dataset, setDataset] = useState<string | undefined>();
  const detail = usePrompt(prompt ? teamId : null, prompt ?? '');
  const ds = useDataset(dataset ? teamId : null, dataset ?? null);
  const [datasetVersion, setDatasetVersion] = useState<string>('latest');

  const toggle = <T,>(list: T[], v: T, max: number) =>
    list.includes(v) ? list.filter((x) => x !== v) : list.length < max ? [...list, v] : list;
  const catalog = (models.data ?? []).filter((m) => m.provider !== 'mock');
  const invalid = !prompt || versions.length === 0 || chosenModels.length === 0 || !dataset;
  const cells = versions.length * chosenModels.length;
  const cases =
    datasetVersion === 'latest'
      ? ds.data?.versions.reduce(
          (m, v) => (v.version > (m?.version ?? 0) ? v : m),
          ds.data.versions[0],
        )?.case_count
      : ds.data?.versions.find((v) => String(v.version) === datasetVersion)?.case_count;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    create.mutate(
      {
        prompt: prompt!,
        versions,
        models: chosenModels,
        dataset: dataset!,
        ...(datasetVersion !== 'latest' && { dataset_version: Number(datasetVersion) }),
      },
      {
        onSuccess: (r) => {
          toast.success('Eval run queued');
          onClose();
          navigate(`/evals/runs/${r.run.id}${search}`);
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title="New eval run"
        description="Every case runs against every chosen version and model, with fallback off so each cell measures exactly one model."
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="new-run"
              variant="primary"
              loading={create.isPending}
              disabled={invalid}
            >
              <Play /> Start run
            </Button>
          </>
        }
      >
        <form id="new-run" onSubmit={submit} className="flex flex-col gap-5">
          {create.error && <Callout tone="danger">{errorMessage(create.error)}</Callout>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Prompt">
              {(p) => (
                <Select
                  {...p}
                  placeholder={prompts.isPending ? 'Loading…' : 'Choose a prompt'}
                  value={prompt}
                  onValueChange={(v) => {
                    setPrompt(v);
                    setVersions([]);
                  }}
                  options={(prompts.data ?? []).map((x) => ({ value: x.name, label: x.name }))}
                />
              )}
            </Field>
            <Field label="Dataset">
              {(p) => (
                <Select
                  {...p}
                  placeholder={datasets.isPending ? 'Loading…' : 'Choose a dataset'}
                  value={dataset}
                  onValueChange={(v) => {
                    setDataset(v);
                    setDatasetVersion('latest');
                  }}
                  options={(datasets.data ?? [])
                    .filter((x) => x.latest_version)
                    .map((x) => ({ value: x.name, label: x.name, hint: `v${x.latest_version}` }))}
                />
              )}
            </Field>
          </div>
          {dataset && ds.data && ds.data.versions.length > 1 && (
            <Field label="Dataset version">
              {(p) => (
                <Select
                  {...p}
                  className="sm:w-60"
                  value={datasetVersion}
                  onValueChange={setDatasetVersion}
                  options={[
                    { value: 'latest', label: 'Latest' },
                    ...ds.data.versions.map((v) => ({
                      value: String(v.version),
                      label: `v${v.version}`,
                      hint: pluralize(v.case_count, 'case'),
                    })),
                  ]}
                />
              )}
            </Field>
          )}
          {prompt && (
            <fieldset>
              <legend className="mb-2 text-[13px] font-medium">
                Versions <span className="font-normal text-muted">(up to 4)</span>
              </legend>
              <div className="flex flex-wrap gap-2">
                {[...(detail.data?.versions ?? [])]
                  .sort((a, b) => b.version - a.version)
                  .map((v) => {
                    const labels = Object.entries(detail.data!.prompt.labels)
                      .filter(([, n]) => n === v.version)
                      .map(([l]) => l);
                    return (
                      <Chip
                        key={v.version}
                        on={versions.includes(v.version)}
                        onClick={() => setVersions((l) => toggle(l, v.version, 4))}
                      >
                        v{v.version}
                        {labels.length > 0 && (
                          <span className="text-muted">· {labels.join(', ')}</span>
                        )}
                      </Chip>
                    );
                  })}
                {detail.data?.versions.length === 0 && (
                  <p className="text-xs text-muted">This prompt has no versions.</p>
                )}
              </div>
            </fieldset>
          )}
          <fieldset>
            <legend className="mb-2 text-[13px] font-medium">
              Models <span className="font-normal text-muted">(up to 4)</span>
            </legend>
            <div className="flex flex-wrap gap-2">
              {catalog.map((m) => (
                <Chip
                  key={m.id}
                  on={chosenModels.includes(m.id)}
                  disabled={!m.configured}
                  onClick={() => setChosenModels((l) => toggle(l, m.id, 4))}
                  title={m.configured ? m.provider : `${m.provider}: no API key`}
                >
                  {m.id}
                </Chip>
              ))}
            </div>
          </fieldset>
          {cells > 0 && cases !== undefined && (
            <p className="rounded-lg bg-surface-2 px-3 py-2 text-[13px]">
              {pluralize(cells, 'cell')} × {pluralize(cases, 'case')} ={' '}
              <span className="font-medium">{pluralize(cells * cases, 'model call')}</span>, billed
              to this team.
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Chip({
  on,
  disabled,
  onClick,
  title,
  children,
}: {
  on: boolean;
  disabled?: boolean;
  onClick: () => void;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 font-mono text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45',
        on
          ? 'border-primary bg-primary-soft text-primary-soft-foreground'
          : 'border-border hover:border-border-strong',
      )}
    >
      {children}
    </button>
  );
}

const EXAMPLE = `[
  {
    "name": "damaged item within window",
    "input": {
      "variables": {},
      "messages": [{ "role": "user", "content": "My order TMT-30001 arrived broken" }]
    },
    "scorer": "exact_decision",
    "expected": { "decision": "refund" }
  }
]`;

/** A dataset version is a JSON list of cases (§11.2), checked by the server. */
function ImportDialog({
  teamId,
  existing,
  onClose,
}: {
  teamId: string;
  existing?: string;
  onClose: () => void;
}) {
  const createDataset = useCreateDataset(teamId);
  const createVersion = useCreateDatasetVersion(teamId);
  const [name, setName] = useState(existing ?? '');
  const [description, setDescription] = useState('');
  const [message, setMessage] = useState('');
  const [json, setJson] = useState('');
  const pending = createDataset.isPending || createVersion.isPending;
  const error = createDataset.error ?? createVersion.error;

  let cases: unknown[] | null = null;
  let jsonError: string | null = null;
  if (json.trim()) {
    try {
      const v: unknown = JSON.parse(json);
      const list = Array.isArray(v) ? v : (v as { cases?: unknown })?.cases;
      if (!Array.isArray(list)) jsonError = 'Expected a JSON array of cases (or {"cases": [...]}).';
      else cases = list;
    } catch {
      jsonError = 'Not valid JSON.';
    }
  }
  const nameError =
    !existing && name && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)
      ? 'Lower-case letters, digits, “.”, “_” or “-”.'
      : null;
  const invalid = !name || Boolean(nameError) || !message.trim() || !cases || cases.length === 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid || !cases) return;
    const done = () => {
      toast.success(`Imported ${pluralize(cases!.length, 'case')}`);
      onClose();
    };
    if (existing) {
      createVersion.mutate({ name, message: message.trim(), cases }, { onSuccess: done });
    } else {
      createDataset.mutate(
        { name, description: description.trim(), message: message.trim(), cases },
        { onSuccess: done },
      );
    }
  };

  const readFile = (file: File) => {
    file.text().then(setJson, () => toast.error('Couldn’t read the file.'));
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={existing ? `New version of ${existing}` : 'Import a dataset'}
        description="Versions are immutable: a run always records exactly which cases it used."
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="import"
              variant="primary"
              loading={pending}
              disabled={invalid}
            >
              <Upload /> Import {cases ? pluralize(cases.length, 'case') : ''}
            </Button>
          </>
        }
      >
        <form id="import" onSubmit={submit} className="flex flex-col gap-4">
          {error && <Callout tone="danger">{errorMessage(error)}</Callout>}
          {!existing && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" error={nameError}>
                {(p) => (
                  <Input
                    {...p}
                    className="font-mono"
                    value={name}
                    onChange={(e) => setName(e.target.value.toLowerCase().trim())}
                    placeholder="refund-cases"
                    autoFocus
                  />
                )}
              </Field>
              <Field label="Description" optional>
                {(p) => (
                  <Input
                    {...p}
                    maxLength={500}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>
            </div>
          )}
          <Field label="What this version contains" hint="Like a commit message.">
            {(p) => (
              <Input
                {...p}
                maxLength={500}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="40 refund cases, 6 adversarial"
              />
            )}
          </Field>
          <Field
            label="Cases (JSON)"
            error={jsonError}
            hint="Scorers: exact_decision, json_field, expected_tools. Up to 500 cases, unique names."
          >
            {(p) => (
              <Textarea
                {...p}
                className="min-h-56 font-mono text-xs"
                value={json}
                onChange={(e) => setJson(e.target.value)}
                placeholder={EXAMPLE}
                spellCheck={false}
              />
            )}
          </Field>
          <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-[13px] text-muted hover:text-foreground">
            <Upload className="size-4" /> Or choose a .json file
            <input
              type="file"
              accept="application/json,.json"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) readFile(f);
              }}
            />
          </label>
          {cases && (
            <p className="text-xs text-muted">
              {pluralize(cases.length, 'case')} read. The server checks each one.
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
