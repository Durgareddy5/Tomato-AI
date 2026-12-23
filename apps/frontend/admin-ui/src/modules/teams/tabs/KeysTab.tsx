import { KeyRound, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { ApiKey } from '@/api/types';
import { RelativeTime } from '@/components/domain/time';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/feedback';
import { Field, Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { formatCount } from '@/utils/format';
import { useIssueKey, useRevokeKey, useUpdateKey } from '../api';
import { KeyRevealDialog } from '../KeyRevealDialog';

export function KeysTab({
  teamId,
  keys,
  canManage,
}: {
  teamId: string;
  keys: ApiKey[];
  canManage: boolean;
}) {
  const [issuing, setIssuing] = useState(false);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const revoke = useRevokeKey(teamId);

  const sorted = [...keys].sort(
    (a, b) =>
      Number(a.status === 'revoked') - Number(b.status === 'revoked') ||
      b.created_at.localeCompare(a.created_at),
  );

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="API keys"
        description="Each key has its own requests-per-minute limit. Changes apply on every gateway within seconds."
        actions={
          canManage && (
            <Button variant="primary" size="sm" onClick={() => setIssuing(true)}>
              <Plus /> New key
            </Button>
          )
        }
      />
      {sorted.length === 0 ? (
        <EmptyState icon={<KeyRound />} title="No keys yet" />
      ) : (
        <Table>
          <THead>
            <tr>
              <TH>Name</TH>
              <TH>Key</TH>
              <TH align="right">RPM</TH>
              <TH>Status</TH>
              <TH>Last used</TH>
              <TH>Created</TH>
              {canManage && <TH className="w-10" aria-label="Actions" />}
            </tr>
          </THead>
          <tbody>
            {sorted.map((k) => (
              <TR key={k.id} className={k.status === 'revoked' ? 'opacity-60' : undefined}>
                <TD className="font-medium">{k.name}</TD>
                <TD>
                  <code className="font-mono text-xs text-muted">{k.prefix}…</code>
                </TD>
                <TD align="right">{formatCount(k.rpm)}</TD>
                <TD>
                  {k.status === 'active' ? (
                    <Badge tone="success">Active</Badge>
                  ) : (
                    <Badge>Revoked {k.revoked_at && <RelativeTime iso={k.revoked_at} />}</Badge>
                  )}
                </TD>
                <TD className="text-muted">
                  <RelativeTime iso={k.last_used_at} />
                </TD>
                <TD className="text-muted">
                  <RelativeTime iso={k.created_at} />
                </TD>
                {canManage && (
                  <TD>
                    {k.status === 'active' && (
                      <Menu>
                        <MenuTrigger asChild>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`Actions for ${k.name}`}
                          >
                            <MoreHorizontal />
                          </Button>
                        </MenuTrigger>
                        <MenuContent>
                          <MenuItem icon={<Pencil />} onSelect={() => setEditing(k)}>
                            Rename or change RPM
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem icon={<Trash2 />} danger onSelect={() => setRevoking(k)}>
                            Revoke key
                          </MenuItem>
                        </MenuContent>
                      </Menu>
                    )}
                  </TD>
                )}
              </TR>
            ))}
          </tbody>
        </Table>
      )}

      <KeyForm
        key={editing?.id ?? (issuing ? 'new' : 'closed')}
        teamId={teamId}
        open={issuing || editing !== null}
        current={editing}
        onClose={() => {
          setIssuing(false);
          setEditing(null);
        }}
        onIssued={(raw) => setRevealed(raw)}
      />
      <KeyRevealDialog apiKey={revealed} onClose={() => setRevealed(null)} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke “${revoking?.name}”?`}
        description="Requests with this key are refused at once, on every gateway. This cannot be undone: issue a new key to restore access."
        confirmLabel="Revoke key"
        onConfirm={() =>
          revoke.mutateAsync(revoking!.id).then(
            () => toast.success('Key revoked'),
            (e: unknown) => {
              toast.error(errorMessage(e));
              throw e;
            },
          )
        }
      />
    </Card>
  );
}

/** Issue a key, or rename one / change its RPM. */
function KeyForm({
  teamId,
  open,
  current,
  onClose,
  onIssued,
}: {
  teamId: string;
  open: boolean;
  current: ApiKey | null;
  onClose: () => void;
  onIssued: (rawKey: string) => void;
}) {
  const issue = useIssueKey(teamId);
  const update = useUpdateKey(teamId);
  const [name, setName] = useState(current?.name ?? '');
  const [rpm, setRpm] = useState(String(current?.rpm ?? 60));
  const rpmNumber = Number(rpm);
  const rpmError =
    rpm.trim() === '' || !Number.isInteger(rpmNumber) || rpmNumber < 1 || rpmNumber > 100_000
      ? 'A whole number from 1 to 100,000.'
      : null;
  const pending = issue.isPending || update.isPending;
  const error = issue.error ?? update.error;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (rpmError) return;
    if (current) {
      const body: { id: string; name?: string; rpm?: number } = { id: current.id };
      if (name.trim() && name.trim() !== current.name) body.name = name.trim();
      if (rpmNumber !== current.rpm) body.rpm = rpmNumber;
      if (body.name === undefined && body.rpm === undefined) return onClose();
      update.mutate(body, {
        onSuccess: () => {
          toast.success('Key updated');
          onClose();
        },
      });
    } else {
      issue.mutate(
        { ...(name.trim() && { name: name.trim() }), rpm: rpmNumber },
        {
          onSuccess: (r) => {
            onClose();
            onIssued(r.api_key);
          },
        },
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="sm"
        title={current ? 'Edit key' : 'New API key'}
        description={current ? `${current.prefix}…` : 'The secret is shown once, right after this.'}
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          {error && <p className="text-[13px] text-danger-foreground">{errorMessage(error)}</p>}
          <Field label="Name" optional={!current} hint="What uses this key, e.g. “checkout-prod”.">
            {(p) => (
              <Input
                {...p}
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
              />
            )}
          </Field>
          <Field
            label="Requests per minute"
            error={rpm.trim() === '' ? null : rpmError}
            hint="Over this, the gateway answers 429 with Retry-After."
          >
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                value={rpm}
                onChange={(e) => setRpm(e.target.value.replace(/[^\d]/g, ''))}
              />
            )}
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={pending} disabled={rpmError !== null}>
              {current ? 'Save' : 'Create key'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
