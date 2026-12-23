import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { PromptDetail } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout } from '@/components/ui/feedback';
import { Field, Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useRuns } from '@/modules/evals/api';
import { formatShort } from '@/utils/format';
import { useMoveLabel } from './api';

const LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
const NEW = '__new';

/**
 * Promotion = moving a label (§11.1). Linking the eval run the decision was
 * based on puts it in the label's history; the server checks that the run
 * belongs to this prompt, includes the version and succeeded.
 */
export function PromoteDialog({
  teamId,
  d,
  initialLabel,
  initialVersion,
  initialRunId,
  onClose,
}: {
  teamId: string;
  d: PromptDetail;
  initialLabel?: string;
  initialVersion: number;
  /** An eval run to cite as the evidence (opened from that run's page). */
  initialRunId?: string;
  onClose: () => void;
}) {
  const move = useMoveLabel(teamId, d.prompt.name);
  const runs = useRuns(teamId);
  const existing = Object.keys(d.prompt.labels);
  const choices = [...new Set(['production', 'staging', ...existing])];
  const [label, setLabel] = useState(initialLabel ?? 'production');
  const [custom, setCustom] = useState('');
  const [version, setVersion] = useState(initialVersion);
  const [reason, setReason] = useState('');
  const [runId, setRunId] = useState(initialRunId ?? 'none');

  const finalLabel = label === NEW ? custom : label;
  const current = d.prompt.labels[finalLabel];
  const labelError =
    label === NEW && custom && !LABEL.test(custom)
      ? 'Lower-case, starting with a letter; up to 32.'
      : null;
  const eligibleRuns = (runs.data ?? []).filter(
    (r) => r.prompt === d.prompt.name && r.status === 'succeeded' && r.versions.includes(version),
  );
  const rollback = current !== undefined && version < current;
  const invalid = !finalLabel || Boolean(labelError) || !reason.trim() || current === version;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    move.mutate(
      {
        label: finalLabel,
        version,
        reason: reason.trim(),
        ...(runId !== 'none' && { eval_run_id: runId }),
      },
      {
        onSuccess: (r) => {
          toast.success(
            r.changed
              ? `${finalLabel} now serves v${version}`
              : `${finalLabel} already served v${version}`,
          );
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={rollback ? 'Roll back' : 'Promote a version'}
        description="Gateways switch to the new version as soon as it is saved: no deploy."
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="promote"
              variant={rollback ? 'danger' : 'primary'}
              loading={move.isPending}
              disabled={invalid}
            >
              {rollback
                ? `Roll back to v${version}`
                : `Point ${finalLabel || 'label'} at v${version}`}
            </Button>
          </>
        }
      >
        <form id="promote" onSubmit={submit} className="flex flex-col gap-4">
          {move.error && <Callout tone="danger">{errorMessage(move.error)}</Callout>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Label">
              {(p) => (
                <Select
                  {...p}
                  value={label}
                  onValueChange={setLabel}
                  options={[
                    ...choices.map((l) => ({
                      value: l,
                      label: l,
                      hint: d.prompt.labels[l] !== undefined ? `now v${d.prompt.labels[l]}` : 'new',
                    })),
                    { value: NEW, label: 'Another label…' },
                  ]}
                />
              )}
            </Field>
            <Field label="Version">
              {(p) => (
                <Select
                  {...p}
                  value={String(version)}
                  onValueChange={(v) => {
                    setVersion(Number(v));
                    setRunId('none');
                  }}
                  options={[...d.versions]
                    .sort((a, b) => b.version - a.version)
                    .map((v) => ({
                      value: String(v.version),
                      label: `v${v.version}`,
                      hint: v.message.slice(0, 40),
                    }))}
                />
              )}
            </Field>
          </div>
          {label === NEW && (
            <Field label="New label" error={labelError}>
              {(p) => (
                <Input
                  {...p}
                  className="font-mono"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value.trim())}
                  placeholder="canary"
                  autoFocus
                />
              )}
            </Field>
          )}
          {current === version && (
            <p className="text-xs text-muted">
              {finalLabel} already points at v{version}.
            </p>
          )}
          {rollback && (
            <Callout tone="warning">
              {finalLabel} moves back from v{current} to v{version}.
            </Callout>
          )}
          <Field
            label="Eval run this is based on"
            optional
            hint="Only finished runs of this prompt that include this version."
          >
            {(p) => (
              <Select
                {...p}
                value={runId}
                onValueChange={setRunId}
                options={[
                  { value: 'none', label: eligibleRuns.length ? 'None' : 'No eligible run' },
                  ...eligibleRuns.map((r) => ({
                    value: r.id,
                    label: `${formatShort(r.created_at)} · ${r.dataset} v${r.dataset_version}`,
                    hint: `${r.models.length} model${r.models.length === 1 ? '' : 's'}`,
                  })),
                ]}
              />
            )}
          </Field>
          <Field label="Reason" hint="Recorded in the label history and the audit log.">
            {(p) => (
              <Textarea
                {...p}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={
                  rollback
                    ? 'v4 escalates too often; back to v3 while we investigate'
                    : 'Higher accuracy on refund-cases v2, same cost'
                }
              />
            )}
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
