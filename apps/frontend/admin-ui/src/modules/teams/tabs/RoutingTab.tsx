import { ArrowDown, ArrowUp, GitBranch, Pencil, Plus, Trash2, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import { useModels } from '@/api/queries';
import type { RoutingPolicy, RoutingStrategy } from '@/api/types';
import { RelativeTime } from '@/components/domain/time';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { Select } from '@/components/ui/select';
import { formatMs } from '@/utils/format';
import { type RoutingBody, useDeleteRouting, usePutRouting, useRouting } from '../api';

const STRATEGIES: Record<RoutingStrategy, string> = {
  cheapest: 'Lowest estimated ₹ cost of this request first',
  fastest: 'Lowest recent median latency first',
  quality: 'Highest catalog tier first',
};
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NONE = '__none__';

export function RoutingTab({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const routing = useRouting(teamId);
  const remove = useDeleteRouting(teamId);
  const [editing, setEditing] = useState<{
    policy: RoutingPolicy | null;
    route: string | null;
    isNew: boolean;
  } | null>(null);
  const [removing, setRemoving] = useState<RoutingPolicy | null>(null);

  if (routing.isPending) return <SkeletonRows rows={5} />;
  if (routing.error)
    return <ErrorState error={routing.error} onRetry={() => void routing.refetch()} />;

  const platform = routing.data.find((p) => p.scope === 'platform' && p.route === null);
  const teamDefault = routing.data.find((p) => p.scope === 'team' && p.route === null);
  const routes = routing.data
    .filter((p) => p.scope === 'team' && p.route !== null)
    .sort((a, b) => a.route!.localeCompare(b.route!));

  return (
    <div className="flex flex-col gap-4">
      <Callout tone="info" icon={<GitBranch />} title="How a request is routed">
        The gateway uses the policy of the request’s X-Tomato-Route, else this team’s default, else
        the platform default. Primaries are ranked by the strategy; fallbacks follow in the order
        listed. A model asked for by name is tried first, with the policy as its fallbacks.
      </Callout>

      <PolicyCard
        title="Team default"
        subtitle={
          teamDefault
            ? 'Every route without its own policy'
            : 'Not set: the platform default applies'
        }
        policy={teamDefault ?? platform}
        inherited={!teamDefault}
        actions={
          canManage &&
          (teamDefault ? (
            <>
              <Button
                size="xs"
                onClick={() => setEditing({ policy: teamDefault, route: null, isNew: false })}
              >
                <Pencil /> Edit
              </Button>
              <Button
                size="icon-sm"
                variant="danger-ghost"
                aria-label="Remove the team default"
                onClick={() => setRemoving(teamDefault)}
              >
                <Trash2 />
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              onClick={() => setEditing({ policy: platform ?? null, route: null, isNew: true })}
            >
              <Plus /> Override for this team
            </Button>
          ))
        }
      />

      <div className="flex items-center justify-between gap-3 pt-2">
        <div>
          <h3 className="text-sm font-semibold">Route policies</h3>
          <p className="text-[13px] text-muted">For requests that send X-Tomato-Route.</p>
        </div>
        {canManage && (
          <Button
            size="sm"
            onClick={() =>
              setEditing({ policy: teamDefault ?? platform ?? null, route: '', isNew: true })
            }
          >
            <Plus /> Add route
          </Button>
        )}
      </div>
      {routes.length === 0 ? (
        <Card className="px-5 py-8 text-center text-[13px] text-muted">
          No route has its own policy.
        </Card>
      ) : (
        routes.map((p) => (
          <PolicyCard
            key={p.id}
            title={p.route!}
            mono
            policy={p}
            actions={
              canManage && (
                <>
                  <Button
                    size="xs"
                    onClick={() => setEditing({ policy: p, route: p.route, isNew: false })}
                  >
                    <Pencil /> Edit
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="danger-ghost"
                    aria-label={`Remove the policy of ${p.route}`}
                    onClick={() => setRemoving(p)}
                  >
                    <Trash2 />
                  </Button>
                </>
              )
            }
          />
        ))
      )}

      {editing && (
        <PolicyEditor
          teamId={teamId}
          start={editing.policy}
          route={editing.route}
          isNew={editing.isNew}
          takenRoutes={routes.map((r) => r.route!)}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removing?.route ? `Remove the policy of ${removing.route}?` : 'Remove the team default?'
        }
        description={
          removing?.route
            ? 'Requests on this route then use the team default (or the platform default).'
            : 'Requests then use the platform default.'
        }
        confirmLabel="Remove policy"
        onConfirm={() =>
          remove.mutateAsync(removing!.route).then(
            () => toast.success('Policy removed'),
            (e: unknown) => {
              toast.error(errorMessage(e));
              throw e;
            },
          )
        }
      />
    </div>
  );
}

function PolicyCard({
  title,
  subtitle,
  policy,
  inherited,
  actions,
  mono,
}: {
  title: string;
  subtitle?: string;
  policy: RoutingPolicy | undefined;
  inherited?: boolean;
  actions?: ReactNode;
  mono?: boolean;
}) {
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <span className={mono ? 'font-mono' : undefined}>{title}</span>
            {inherited && <Badge>Platform default</Badge>}
          </span>
        }
        description={subtitle}
        actions={actions}
      />
      <CardBody>
        {!policy ? (
          <p className="text-[13px] text-muted">No policy.</p>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
              <span>
                Strategy <span className="font-medium capitalize">{policy.strategy}</span>
              </span>
              <span className="text-muted">Timeout {formatMs(policy.timeout_ms)}</span>
              <span className="text-muted">
                Updated <RelativeTime iso={policy.updated_at} />
              </span>
            </div>
            <ol className="flex flex-col gap-1.5">
              {policy.entries.map((e, i) => (
                <li
                  key={`${e.model}-${i}`}
                  className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-[13px]"
                >
                  <span className="tabular w-4 text-xs text-subtle">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {e.model} <span className="text-muted">· {e.provider}</span>
                  </span>
                  <Badge
                    tone={
                      e.role === 'primary' ? 'primary' : e.role === 'shadow' ? 'info' : 'neutral'
                    }
                  >
                    {e.role}
                  </Badge>
                </li>
              ))}
            </ol>
            {policy.shadow && (
              <p className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2 text-[13px]">
                <Badge tone="info">shadow</Badge>
                <span className="min-w-0 truncate">
                  {policy.shadow.model}{' '}
                  <span className="text-muted">· {policy.shadow.provider}</span>
                </span>
                <span className="text-muted">
                  gets a copy of {policy.shadow.sample_pct}% of requests, never served
                </span>
              </p>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

type DraftEntry = RoutingBody['entries'][number];

function PolicyEditor({
  teamId,
  start,
  route: initialRoute,
  isNew,
  takenRoutes,
  onClose,
}: {
  teamId: string;
  start: RoutingPolicy | null;
  /** null: the team default; '' or a name: a route policy. */
  route: string | null;
  isNew: boolean;
  takenRoutes: string[];
  onClose: () => void;
}) {
  const models = useModels();
  const put = usePutRouting(teamId);
  const forRoute = initialRoute !== null;
  const [route, setRoute] = useState(initialRoute ?? '');
  const [strategy, setStrategy] = useState<RoutingStrategy>(start?.strategy ?? 'cheapest');
  const [timeoutS, setTimeoutS] = useState(String((start?.timeout_ms ?? 60_000) / 1000));
  const [shadowModel, setShadowModel] = useState(start?.shadow?.model ?? NONE);
  const [shadowPct, setShadowPct] = useState(String(start?.shadow?.sample_pct ?? 10));
  const [entries, setEntries] = useState<DraftEntry[]>(
    (start?.entries ?? [])
      .filter((e): e is typeof e & { role: 'primary' | 'fallback' } => e.role !== 'shadow')
      .map((e) => ({ provider: e.provider, model: e.model, role: e.role, weight: e.weight })),
  );

  const catalog = (models.data ?? []).filter((m) => m.provider !== 'mock');
  const unused = catalog.filter((m) => !entries.some((e) => e.model === m.id));

  const routeError =
    forRoute && isNew
      ? !ROUTE.test(route)
        ? 'Letters, digits, “.”, “_” or “-”, up to 64.'
        : takenRoutes.includes(route)
          ? 'This route already has a policy: edit it instead.'
          : null
      : null;
  const timeoutMs = Math.round(Number(timeoutS) * 1000);
  const timeoutError =
    !Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000
      ? 'From 1 to 300 seconds.'
      : null;
  const entriesError =
    entries.length === 0
      ? 'Add at least one model.'
      : !entries.some((e) => e.role === 'primary')
        ? 'At least one model must be a primary.'
        : null;
  const shadowSpec = catalog.find((m) => m.id === shadowModel);
  const pct = Number(shadowPct);
  const shadowError =
    shadowModel === NONE
      ? null
      : entries.some((e) => e.model === shadowModel)
        ? 'Already serves this policy: pick another model to compare.'
        : !Number.isInteger(pct) || pct < 1 || pct > 100
          ? 'A whole number from 1 to 100.'
          : null;
  const invalid = Boolean(routeError || timeoutError || entriesError || shadowError);

  const move = (i: number, d: -1 | 1) =>
    setEntries((list) => {
      const next = [...list];
      const [item] = next.splice(i, 1);
      next.splice(i + d, 0, item!);
      return next;
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    put.mutate(
      {
        route: forRoute ? route : null,
        body: {
          strategy,
          timeout_ms: timeoutMs,
          entries,
          shadow: shadowSpec
            ? { provider: shadowSpec.provider, model: shadowSpec.id, sample_pct: pct }
            : null,
        },
      },
      {
        onSuccess: () => {
          toast.success('Routing saved. Gateways apply it within seconds.');
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={
          forRoute
            ? isNew
              ? 'New route policy'
              : `Edit ${initialRoute}`
            : isNew
              ? 'Team default policy'
              : 'Edit team default'
        }
        description={
          isNew && start ? 'Starts as a copy of the policy that applies today.' : undefined
        }
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="policy-form"
              variant="primary"
              loading={put.isPending}
              disabled={invalid}
            >
              Save policy
            </Button>
          </>
        }
      >
        <form id="policy-form" onSubmit={submit} className="flex flex-col gap-5">
          {put.error && <Callout tone="danger">{errorMessage(put.error)}</Callout>}
          {forRoute && isNew && (
            <Field
              label="Route"
              error={route ? routeError : null}
              hint="The X-Tomato-Route value, e.g. “support-summary”."
            >
              {(p) => (
                <Input
                  {...p}
                  className="font-mono"
                  value={route}
                  onChange={(e) => setRoute(e.target.value.trim())}
                  autoFocus
                />
              )}
            </Field>
          )}
          <div>
            <p className="mb-1.5 text-[13px] font-medium">Strategy</p>
            <Segmented
              aria-label="Strategy"
              value={strategy}
              onValueChange={setStrategy}
              options={[
                { value: 'cheapest', label: 'Cheapest' },
                { value: 'fastest', label: 'Fastest' },
                { value: 'quality', label: 'Quality' },
              ]}
            />
            <p className="mt-1.5 text-xs text-muted">{STRATEGIES[strategy]}.</p>
          </div>
          <Field
            label="Timeout (seconds)"
            error={timeoutError}
            hint="One deadline for the failover loop: every attempt together."
          >
            {(p) => (
              <Input
                {...p}
                className="w-32"
                inputMode="decimal"
                value={timeoutS}
                onChange={(e) => setTimeoutS(e.target.value)}
              />
            )}
          </Field>
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-[13px] font-medium">Models, in order</p>
              <span className="text-xs text-muted">{entries.length} / 10</span>
            </div>
            <ol className="flex flex-col gap-2">
              {entries.map((e, i) => (
                <li
                  key={e.model}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2 sm:flex-nowrap"
                >
                  <span className="tabular w-5 text-center text-xs text-subtle">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px]">
                    {e.model} <span className="text-muted">· {e.provider}</span>
                  </span>
                  <Select
                    size="sm"
                    aria-label={`Role of ${e.model}`}
                    className="w-32"
                    value={e.role}
                    onValueChange={(role) =>
                      setEntries((list) => list.map((x, j) => (j === i ? { ...x, role } : x)))
                    }
                    options={[
                      { value: 'primary', label: 'Primary' },
                      { value: 'fallback', label: 'Fallback' },
                    ]}
                  />
                  <span className="flex">
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Move up"
                      disabled={i === 0}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Move down"
                      disabled={i === entries.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Remove ${e.model}`}
                      onClick={() => setEntries((list) => list.filter((_, j) => j !== i))}
                    >
                      <X />
                    </Button>
                  </span>
                </li>
              ))}
            </ol>
            {entries.length < 10 && unused.length > 0 && (
              <div className="mt-2">
                <Select
                  aria-label="Add a model"
                  placeholder="Add a model…"
                  value={undefined}
                  icon={<Plus />}
                  onValueChange={(id) => {
                    const m = catalog.find((x) => x.id === id);
                    if (!m) return;
                    setEntries((list) => [
                      ...list,
                      {
                        provider: m.provider,
                        model: m.id,
                        role: list.some((x) => x.role === 'primary') ? 'fallback' : 'primary',
                        weight: 100,
                      },
                    ]);
                  }}
                  options={unused.map((m) => ({
                    value: m.id,
                    label: m.id,
                    hint: `${m.provider}${m.configured ? '' : ' · no key'}`,
                  }))}
                />
              </div>
            )}
            {entriesError && <p className="mt-2 text-xs text-danger-foreground">{entriesError}</p>}
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-[13px] font-medium">Shadow traffic</p>
            <p className="mt-0.5 mb-3 text-xs text-muted">
              After each answer, a sample of requests also goes to a candidate model. Its answer is
              compared, never shown or executed, and its cost is the platform's, not this team's.
            </p>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
              <Field label="Candidate model">
                {(p) => (
                  <Select
                    {...p}
                    value={shadowModel}
                    onValueChange={setShadowModel}
                    options={[
                      { value: NONE, label: 'None' },
                      ...catalog
                        .filter((m) => !entries.some((e) => e.model === m.id))
                        .map((m) => ({
                          value: m.id,
                          label: m.id,
                          hint: `${m.provider}${m.configured ? '' : ' · no key'}`,
                        })),
                    ]}
                  />
                )}
              </Field>
              {shadowModel !== NONE && (
                <Field label="Sample %">
                  {(p) => (
                    <Input
                      {...p}
                      inputMode="numeric"
                      value={shadowPct}
                      onChange={(e) => setShadowPct(e.target.value.trim())}
                    />
                  )}
                </Field>
              )}
            </div>
            {shadowError && <p className="mt-2 text-xs text-danger-foreground">{shadowError}</p>}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
