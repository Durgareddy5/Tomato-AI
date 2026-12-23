import { Eraser, Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { CachePolicy, CacheScope } from '@/api/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input, Label } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { Switch } from '@/components/ui/switch';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { formatCount, formatMs } from '@/utils/format';
import {
  useCachePolicy,
  useDeleteCacheRule,
  usePurgeCache,
  usePutCacheRule,
  useUpdateCache,
} from '../api';

/** §9.1: who may share a cached answer. */
const SCOPES: Record<CacheScope, { label: string; text: string }> = {
  none: { label: 'Never', text: 'Never cached (anything about one customer).' },
  team: { label: 'Team', text: 'Shared across the team’s requests (public FAQs, summaries).' },
  user: {
    label: 'Same user',
    text: 'Shared only for the same end user (the OpenAI user field or X-Tomato-User); not cached without one.',
  },
};
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ttlLabel = (s: number) => formatMs(s * 1000);

export function CacheTab({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const cache = useCachePolicy(teamId);
  const update = useUpdateCache(teamId);
  const remove = useDeleteCacheRule(teamId);
  const purge = usePurgeCache(teamId);
  const [editing, setEditing] = useState<{ route: string; isNew: boolean } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);
  const [defaults, setDefaults] = useState(false);

  if (cache.isPending) return <SkeletonRows rows={5} />;
  if (cache.error) return <ErrorState error={cache.error} onRetry={() => void cache.refetch()} />;
  const c = cache.data;
  const rules = [...c.rules].sort((a, b) =>
    a.route === '*' ? 1 : b.route === '*' ? -1 : a.route.localeCompare(b.route),
  );

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader
          title="Semantic cache"
          description="Answers a repeated question from a stored answer, matched by meaning. Off for every route unless a rule turns it on."
          actions={
            canManage && (
              <Button size="xs" variant="danger-ghost" onClick={() => setPurging(true)}>
                <Eraser /> Purge cache
              </Button>
            )
          }
        />
        <CardBody className="flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Label htmlFor="cache-enabled">Cache enabled for this team</Label>
              <p className="mt-0.5 text-xs text-muted">
                Off: no route is cached, whatever its rule.
              </p>
            </div>
            <Switch
              id="cache-enabled"
              checked={c.enabled}
              disabled={!canManage || update.isPending}
              onCheckedChange={(enabled) =>
                update.mutate(
                  { enabled },
                  {
                    onSuccess: () => toast.success(enabled ? 'Cache enabled' : 'Cache disabled'),
                    onError: (e) => toast.error(errorMessage(e)),
                  },
                )
              }
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-2/60 px-3 py-2.5 text-[13px]">
            <span>
              Defaults: similarity ≥ <span className="tabular font-medium">{c.threshold}</span>,
              kept for <span className="font-medium">{ttlLabel(c.ttl_s)}</span>
            </span>
            {canManage && (
              <Button size="xs" onClick={() => setDefaults(true)}>
                <Pencil /> Change defaults
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          title="Rules by route"
          description="A route’s own rule applies, else the * rule, else the route is not cached."
          actions={
            canManage && (
              <Button size="sm" onClick={() => setEditing({ route: '', isNew: true })}>
                <Plus /> Add rule
              </Button>
            )
          }
        />
        {rules.length === 0 ? (
          <p className="px-5 py-8 text-center text-[13px] text-muted">
            No rules: nothing is cached for this team.
          </p>
        ) : (
          <Table>
            <THead>
              <tr>
                <TH>Route</TH>
                <TH>Shared with</TH>
                <TH align="right">Similarity</TH>
                <TH align="right">Kept for</TH>
                {canManage && <TH className="w-20" aria-label="Actions" />}
              </tr>
            </THead>
            <tbody>
              {rules.map((r) => (
                <TR key={r.route}>
                  <TD>
                    <code className="font-mono text-xs">{r.route}</code>
                    {r.route === '*' && (
                      <span className="ml-2 text-xs text-muted">every other route</span>
                    )}
                  </TD>
                  <TD>
                    <Badge tone={r.scope === 'none' ? 'neutral' : 'success'}>
                      {SCOPES[r.scope].label}
                    </Badge>
                  </TD>
                  <TD align="right">
                    {r.threshold ?? <span className="text-muted">{c.threshold} (default)</span>}
                  </TD>
                  <TD align="right">
                    {r.ttl_s !== null ? (
                      ttlLabel(r.ttl_s)
                    ) : (
                      <span className="text-muted">{ttlLabel(c.ttl_s)} (default)</span>
                    )}
                  </TD>
                  {canManage && (
                    <TD>
                      <span className="flex justify-end">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Edit ${r.route}`}
                          onClick={() => setEditing({ route: r.route, isNew: false })}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="danger-ghost"
                          aria-label={`Remove ${r.route}`}
                          onClick={() => setRemoving(r.route)}
                        >
                          <Trash2 />
                        </Button>
                      </span>
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {editing && (
        <RuleForm
          teamId={teamId}
          policy={c}
          route={editing.route}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
        />
      )}
      {defaults && <DefaultsForm teamId={teamId} policy={c} onClose={() => setDefaults(false)} />}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove the rule for ${removing}?`}
        description={
          removing === '*'
            ? 'Routes without their own rule are then not cached.'
            : 'The route then follows the * rule, or is not cached.'
        }
        confirmLabel="Remove rule"
        onConfirm={() =>
          remove.mutateAsync(removing!).then(
            () => toast.success('Rule removed'),
            (e: unknown) => {
              toast.error(errorMessage(e));
              throw e;
            },
          )
        }
      />
      <ConfirmDialog
        open={purging}
        onOpenChange={setPurging}
        title="Purge every cached answer of this team?"
        description="The next requests go to a provider again (and cost again) until the cache refills."
        confirmLabel="Purge cache"
        onConfirm={() =>
          purge.mutateAsync().then(
            (r) =>
              toast.success(
                `Purged ${formatCount(r.deleted)} cached ${r.deleted === 1 ? 'answer' : 'answers'}`,
              ),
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

/** 0.90–1 and 60 s–7 days: the database's bounds (010_semantic_cache.sql). */
function thresholdError(v: string): string | null {
  const n = Number(v);
  return v.trim() === '' || !Number.isFinite(n) || n < 0.9 || n > 1 ? 'From 0.90 to 1.' : null;
}
function ttlError(v: string): string | null {
  const n = Number(v);
  return v.trim() === '' || !Number.isInteger(n) || n < 60 || n > 604_800
    ? 'Whole seconds, 60 to 604,800 (7 days).'
    : null;
}

function RuleForm({
  teamId,
  policy,
  route: initialRoute,
  isNew,
  onClose,
}: {
  teamId: string;
  policy: CachePolicy;
  route: string;
  isNew: boolean;
  onClose: () => void;
}) {
  const put = usePutCacheRule(teamId);
  const current = policy.rules.find((r) => r.route === initialRoute);
  const [route, setRoute] = useState(initialRoute);
  const [scope, setScope] = useState<CacheScope>(current?.scope ?? 'team');
  const [ownThreshold, setOwnThreshold] = useState(
    current?.threshold !== null && current !== undefined,
  );
  const [threshold, setThreshold] = useState(String(current?.threshold ?? policy.threshold));
  const [ownTtl, setOwnTtl] = useState(current?.ttl_s !== null && current !== undefined);
  const [ttl, setTtl] = useState(String(current?.ttl_s ?? policy.ttl_s));

  const routeError =
    isNew && route !== '*' && !ROUTE.test(route)
      ? '“*” or letters, digits, “.”, “_” or “-”, up to 64.'
      : isNew && policy.rules.some((r) => r.route === route)
        ? 'This route already has a rule.'
        : null;
  const tErr = ownThreshold ? thresholdError(threshold) : null;
  const ttlErr = ownTtl ? ttlError(ttl) : null;
  const invalid = Boolean(routeError || tErr || ttlErr || !route);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    put.mutate(
      {
        route,
        scope,
        threshold: ownThreshold ? Number(threshold) : null,
        ttl_s: ownTtl ? Number(ttl) : null,
      },
      {
        onSuccess: () => {
          toast.success('Cache rule saved');
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={isNew ? 'New cache rule' : `Rule for ${initialRoute}`}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="cache-rule"
              variant="primary"
              loading={put.isPending}
              disabled={invalid}
            >
              Save rule
            </Button>
          </>
        }
      >
        <form id="cache-rule" onSubmit={submit} className="flex flex-col gap-5">
          {put.error && <Callout tone="danger">{errorMessage(put.error)}</Callout>}
          {isNew && (
            <Field
              label="Route"
              error={route ? routeError : null}
              hint="An X-Tomato-Route value, or * for every route without its own rule."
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
            <p className="mb-1.5 text-[13px] font-medium">Shared with</p>
            <Segmented
              aria-label="Shared with"
              value={scope}
              onValueChange={setScope}
              options={(Object.keys(SCOPES) as CacheScope[]).map((s) => ({
                value: s,
                label: SCOPES[s].label,
              }))}
            />
            <p className="mt-1.5 text-xs text-muted">{SCOPES[scope].text}</p>
          </div>
          {scope !== 'none' && (
            <>
              <OverrideField
                label="Similarity threshold"
                own={ownThreshold}
                setOwn={setOwnThreshold}
                fallback={`Team default ${policy.threshold}`}
                error={tErr}
                hint="Higher is stricter: near 1, only near-identical questions match."
              >
                <Input
                  className="w-28"
                  inputMode="decimal"
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  aria-label="Similarity threshold"
                />
              </OverrideField>
              <OverrideField
                label="Kept for (seconds)"
                own={ownTtl}
                setOwn={setOwnTtl}
                fallback={`Team default ${ttlLabel(policy.ttl_s)}`}
                error={ttlErr}
              >
                <Input
                  className="w-28"
                  inputMode="numeric"
                  value={ttl}
                  onChange={(e) => setTtl(e.target.value.replace(/[^\d]/g, ''))}
                  aria-label="Kept for, in seconds"
                />
              </OverrideField>
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function OverrideField({
  label,
  own,
  setOwn,
  fallback,
  error,
  hint,
  children,
}: {
  label: string;
  own: boolean;
  setOwn: (v: boolean) => void;
  fallback: string;
  error: string | null;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[13px] font-medium">{label}</span>
        <Segmented
          size="sm"
          aria-label={`${label}: source`}
          value={own ? 'own' : 'default'}
          onValueChange={(v) => setOwn(v === 'own')}
          options={[
            { value: 'default', label: 'Default' },
            { value: 'own', label: 'Custom' },
          ]}
        />
      </div>
      <div className="mt-2">
        {own ? children : <p className="text-[13px] text-muted">{fallback}</p>}
        {own && error && <p className="mt-1 text-xs text-danger-foreground">{error}</p>}
        {own && hint && !error && <p className="mt-1 text-xs text-muted">{hint}</p>}
      </div>
    </div>
  );
}

function DefaultsForm({
  teamId,
  policy,
  onClose,
}: {
  teamId: string;
  policy: CachePolicy;
  onClose: () => void;
}) {
  const update = useUpdateCache(teamId);
  const [threshold, setThreshold] = useState(String(policy.threshold));
  const [ttl, setTtl] = useState(String(policy.ttl_s));
  const tErr = thresholdError(threshold);
  const ttlErr = ttlError(ttl);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (tErr || ttlErr) return;
    update.mutate(
      { threshold: Number(threshold), ttl_s: Number(ttl) },
      {
        onSuccess: () => {
          toast.success('Cache defaults saved');
          onClose();
        },
      },
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="sm"
        title="Cache defaults"
        description="Used by every rule that does not set its own."
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="cache-defaults"
              variant="primary"
              loading={update.isPending}
              disabled={Boolean(tErr || ttlErr)}
            >
              Save
            </Button>
          </>
        }
      >
        <form id="cache-defaults" onSubmit={submit} className="flex flex-col gap-4">
          {update.error && <Callout tone="danger">{errorMessage(update.error)}</Callout>}
          <Field
            label="Similarity threshold"
            error={tErr}
            hint="0.90 to 1. The platform default is 0.95."
          >
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
                autoFocus
              />
            )}
          </Field>
          <Field
            label="Kept for (seconds)"
            error={ttlErr}
            hint="60 to 604,800. The platform default is 3,600 (1 hour)."
          >
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                value={ttl}
                onChange={(e) => setTtl(e.target.value.replace(/[^\d]/g, ''))}
              />
            )}
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
