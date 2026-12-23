import { Plus, Wand2, X } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { PromptVariable } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useCreateVersion, usePromptVersion } from './api';

const TYPES = ['string', 'number', 'integer', 'boolean'] as const;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** The same rule as @tomato/core placeholdersOf. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;
const placeholdersOf = (t: string) => [...new Set([...t.matchAll(PLACEHOLDER)].map((m) => m[1]!))];

/**
 * A new immutable version, starting from the latest one. The checks the
 * server makes (§11.1) are shown while typing, so a save rarely fails.
 */
export function NewVersionDialog({
  teamId,
  name,
  open,
  onOpenChange,
  basedOn,
  onCreated,
}: {
  teamId: string;
  name: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  basedOn: number | null;
  onCreated: (version: number) => void;
}) {
  const base = usePromptVersion(teamId, name, open ? basedOn : null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="xl"
        title="New version"
        description={
          basedOn
            ? `Starts from v${basedOn}. Saving serves nothing until a label points at it.`
            : 'Saving serves nothing until a label points at it.'
        }
      >
        {basedOn && base.isPending ? (
          <SkeletonRows rows={6} className="p-0" />
        ) : (
          <VersionForm
            key={basedOn ?? 'empty'}
            teamId={teamId}
            name={name}
            start={
              base.data
                ? {
                    template: base.data.template,
                    variables: base.data.variables,
                    config: base.data.config,
                  }
                : { template: '', variables: [], config: {} }
            }
            onDone={(v) => {
              onOpenChange(false);
              onCreated(v);
            }}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function VersionForm({
  teamId,
  name,
  start,
  onDone,
  onCancel,
}: {
  teamId: string;
  name: string;
  start: { template: string; variables: PromptVariable[]; config: Record<string, unknown> };
  onDone: (version: number) => void;
  onCancel: () => void;
}) {
  const create = useCreateVersion(teamId, name);
  const [template, setTemplate] = useState(start.template);
  const [variables, setVariables] = useState<PromptVariable[]>(start.variables);
  const [config, setConfig] = useState(
    Object.keys(start.config).length ? JSON.stringify(start.config, null, 2) : '',
  );
  const [message, setMessage] = useState('');

  const used = placeholdersOf(template);
  const declared = variables.map((v) => v.name);
  const undeclared = used.filter((u) => !declared.includes(u));
  const unused = declared.filter((d) => d && !used.includes(d));
  const badNames = variables.filter((v) => !VAR_NAME.test(v.name)).length;
  const duplicate = new Set(declared).size !== declared.length;

  let parsedConfig: Record<string, unknown> | null = {};
  let configError: string | null = null;
  if (config.trim()) {
    try {
      const v: unknown = JSON.parse(config);
      if (typeof v !== 'object' || v === null || Array.isArray(v))
        configError = 'Must be a JSON object.';
      else parsedConfig = v as Record<string, unknown>;
    } catch {
      configError = 'Not valid JSON.';
    }
    if (configError) parsedConfig = null;
  }

  const problems = [
    !template.trim() && 'The template is empty.',
    undeclared.length > 0 && `Declare ${undeclared.map((u) => `{{${u}}}`).join(', ')}.`,
    unused.length > 0 && `Not used in the template: ${unused.join(', ')}.`,
    badNames > 0 && 'A variable name is letters, digits and _, not starting with a digit.',
    duplicate && 'Variable names must be unique.',
    configError && `Settings: ${configError}`,
    !message.trim() && 'Describe the change (the commit message).',
  ].filter((p): p is string => typeof p === 'string');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problems.length > 0 || parsedConfig === null) return;
    create.mutate(
      {
        template,
        variables: variables.map((v) => ({
          name: v.name,
          type: v.type,
          required: v.required,
          ...(v.description?.trim() && { description: v.description.trim() }),
        })),
        config: parsedConfig,
        message: message.trim(),
      },
      {
        onSuccess: (r) => {
          toast.success(`v${r.version.version} created`);
          onDone(r.version.version);
        },
      },
    );
  };

  const setVar = (i: number, patch: Partial<PromptVariable>) =>
    setVariables((list) => list.map((v, j) => (j === i ? { ...v, ...patch } : v)));

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      {create.error && <Callout tone="danger">{errorMessage(create.error)}</Callout>}
      <Field label="Template" hint="Plain text with {{variable}} placeholders; no other syntax.">
        {(p) => (
          <Textarea
            {...p}
            className="min-h-56 font-mono text-[12.5px]"
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
            spellCheck={false}
          />
        )}
      </Field>

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[13px] font-medium">Variables</p>
          <div className="flex gap-2">
            {undeclared.length > 0 && (
              <Button
                size="xs"
                onClick={() =>
                  setVariables((list) => [
                    ...list,
                    ...undeclared.map((n) => ({ name: n, type: 'string', required: true })),
                  ])
                }
              >
                <Wand2 /> Add {undeclared.length} from template
              </Button>
            )}
            <Button
              size="xs"
              onClick={() =>
                setVariables((list) => [...list, { name: '', type: 'string', required: true }])
              }
            >
              <Plus /> Add
            </Button>
          </div>
        </div>
        {variables.length === 0 ? (
          <p className="text-xs text-muted">No variables.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {variables.map((v, i) => (
              <li
                key={i}
                className="grid grid-cols-2 items-center gap-2 rounded-lg border border-border p-2 sm:grid-cols-[1fr_8rem_auto_1.5fr_auto]"
              >
                <Input
                  aria-label="Variable name"
                  className="h-8 font-mono text-xs"
                  value={v.name}
                  onChange={(e) => setVar(i, { name: e.target.value.trim() })}
                  placeholder="order_id"
                  aria-invalid={v.name !== '' && !VAR_NAME.test(v.name) ? true : undefined}
                />
                <Select
                  size="sm"
                  aria-label="Type"
                  value={v.type}
                  onValueChange={(type) => setVar(i, { type })}
                  options={TYPES.map((t) => ({ value: t, label: t }))}
                />
                <label className="flex items-center gap-2 text-xs text-muted">
                  <Switch
                    checked={v.required}
                    onCheckedChange={(required) => setVar(i, { required })}
                    aria-label="Required"
                  />
                  Required
                </label>
                <Input
                  aria-label="Description"
                  className="h-8 text-xs"
                  maxLength={200}
                  value={v.description ?? ''}
                  onChange={(e) => setVar(i, { description: e.target.value })}
                  placeholder="Description (optional)"
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove ${v.name || 'variable'}`}
                  onClick={() => setVariables((list) => list.filter((_, j) => j !== i))}
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Field
        label="Recommended settings (JSON)"
        optional
        error={configError}
        hint="temperature, top_p, max_tokens, response_format, tools, tool_choice. Never the model."
      >
        {(p) => (
          <Textarea
            {...p}
            className="min-h-24 font-mono text-xs"
            value={config}
            onChange={(e) => setConfig(e.target.value)}
            placeholder={'{\n  "temperature": 0.2\n}'}
            spellCheck={false}
          />
        )}
      </Field>

      <Field
        label="What changed"
        hint="The commit message, shown in the version list and the audit log."
      >
        {(p) => (
          <Input
            {...p}
            maxLength={500}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Ask for the order id before checking eligibility"
          />
        )}
      </Field>

      {problems.length > 0 && (template || message) && (
        <ul className="list-inside list-disc text-xs text-warning-foreground">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-col-reverse gap-2 border-t border-border pt-4 sm:flex-row sm:justify-end">
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          loading={create.isPending}
          disabled={problems.length > 0}
        >
          Create version
        </Button>
      </div>
    </form>
  );
}
