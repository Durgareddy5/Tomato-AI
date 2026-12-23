import { Plus, ShieldCheck, X } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { Guardrails, PiiMode } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input, Label } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/utils/cn';
import { useGuardrails, useUpdateGuardrails } from '../api';

/** §8.2: what happens to PII the gateway finds in a request. */
const PII_MODES: Array<{ value: PiiMode; label: string; text: string }> = [
  {
    value: 'restore',
    label: 'Restore',
    text: 'Tokens go to the provider; the real values are put back in the response.',
  },
  {
    value: 'mask',
    label: 'Mask',
    text: 'Values are replaced for good. Nothing is stored.',
  },
  {
    value: 'tokenize_only',
    label: 'Tokenize only',
    text: 'Tokens come back; your app restores them with POST /v1/pii/restore and its own key.',
  },
];

const TTL_PRESETS = [
  { s: 3_600, label: '1 hour' },
  { s: 86_400, label: '1 day' },
  { s: 604_800, label: '7 days' },
];

export function GuardrailsTab({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const guardrails = useGuardrails(teamId);
  if (guardrails.isPending) return <SkeletonRows rows={5} />;
  if (guardrails.error) {
    return <ErrorState error={guardrails.error} onRetry={() => void guardrails.refetch()} />;
  }
  // Keyed by the saved values: after a save the form starts from what the server returned.
  return (
    <GuardrailsForm
      key={JSON.stringify(guardrails.data)}
      teamId={teamId}
      saved={guardrails.data}
      canManage={canManage}
    />
  );
}

function GuardrailsForm({
  teamId,
  saved,
  canManage,
}: {
  teamId: string;
  saved: Guardrails;
  canManage: boolean;
}) {
  const update = useUpdateGuardrails(teamId);
  const [mode, setMode] = useState<PiiMode>(saved.pii_mode);
  const [ttl, setTtl] = useState(String(saved.pii_ttl_s));
  const [storePrompts, setStorePrompts] = useState(saved.store_prompts);
  const [topics, setTopics] = useState<string[]>(saved.blocked_topics);
  const [draft, setDraft] = useState('');

  const ttlNumber = Number(ttl);
  const ttlError =
    !Number.isInteger(ttlNumber) || ttlNumber < 60 || ttlNumber > 604_800
      ? 'From 60 seconds to 7 days (604,800 s).'
      : null;
  const changes: Partial<Guardrails> = {};
  if (mode !== saved.pii_mode) changes.pii_mode = mode;
  if (!ttlError && ttlNumber !== saved.pii_ttl_s) changes.pii_ttl_s = ttlNumber;
  if (storePrompts !== saved.store_prompts) changes.store_prompts = storePrompts;
  if (JSON.stringify(topics) !== JSON.stringify(saved.blocked_topics))
    changes.blocked_topics = topics;
  const dirty = Object.keys(changes).length > 0;

  const addTopic = () => {
    const t = draft.trim().replace(/\s+/g, ' ');
    if (!t || t.length > 200) return;
    if (!topics.some((x) => x.toLowerCase() === t.toLowerCase()) && topics.length < 100) {
      setTopics([...topics, t]);
    }
    setDraft('');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || ttlError) return;
    update.mutate(changes, {
      onSuccess: () => toast.success('Guardrails saved. Gateways apply them within seconds.'),
      onError: (err) => toast.error(errorMessage(err)),
    });
  };

  const disabled = !canManage;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <Card>
        <CardHeader
          title="Personal data (PII)"
          description="Phone numbers, email addresses, Aadhaar and PAN numbers are found in every request and never reach a provider raw."
        />
        <CardBody className="flex flex-col gap-5">
          <fieldset disabled={disabled}>
            <legend className="mb-2 text-[13px] font-medium">Mode</legend>
            <div className="grid gap-2 md:grid-cols-3">
              {PII_MODES.map((m) => (
                <label
                  key={m.value}
                  className={cn(
                    'flex cursor-pointer flex-col gap-1 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/30',
                    mode === m.value
                      ? 'border-primary bg-primary-soft/50'
                      : 'border-border hover:border-border-strong',
                    disabled && 'cursor-not-allowed opacity-70',
                  )}
                >
                  <span className="flex items-center gap-2 text-[13px] font-medium">
                    <input
                      type="radio"
                      name="pii_mode"
                      value={m.value}
                      checked={mode === m.value}
                      onChange={() => setMode(m.value)}
                      className="accent-[var(--primary)]"
                    />
                    {m.label}
                  </span>
                  <span className="text-xs text-muted">{m.text}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {mode !== 'mask' && (
            <Field
              label="Vault retention"
              error={ttlError}
              hint="How long a token can be restored. After that it stays a token."
            >
              {(p) => (
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    {...p}
                    disabled={disabled}
                    className="w-32"
                    inputMode="numeric"
                    value={ttl}
                    onChange={(e) => setTtl(e.target.value.replace(/[^\d]/g, ''))}
                    aria-label="Retention in seconds"
                  />
                  <span className="text-[13px] text-muted">seconds</span>
                  {TTL_PRESETS.map((t) => (
                    <Button
                      key={t.s}
                      size="xs"
                      variant={ttlNumber === t.s ? 'primary' : 'secondary'}
                      disabled={disabled}
                      onClick={() => setTtl(String(t.s))}
                    >
                      {t.label}
                    </Button>
                  ))}
                </div>
              )}
            </Field>
          )}
          <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
            <div>
              <Label htmlFor="store-prompts">Keep content previews in traces</Label>
              <p className="mt-0.5 text-xs text-muted">
                Sampled, first 500 characters, with PII already tokenized. Off: traces keep metadata
                only.
              </p>
            </div>
            <Switch
              id="store-prompts"
              checked={storePrompts}
              onCheckedChange={setStorePrompts}
              disabled={disabled}
            />
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Blocked topics"
          description="A request whose last user message is about one of these is refused with 400 content_policy_violation, before any provider is called. Matched by phrase and by meaning."
        />
        <CardBody className="flex flex-col gap-3">
          {topics.length === 0 ? (
            <p className="flex items-center gap-2 text-[13px] text-muted">
              <ShieldCheck className="size-4" /> No topics are blocked.
            </p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {topics.map((t) => (
                <li
                  key={t}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md bg-surface-2 pr-1 pl-2.5 text-[13px] ring-1 ring-border ring-inset"
                >
                  {t}
                  {canManage && (
                    <button
                      type="button"
                      aria-label={`Remove ${t}`}
                      onClick={() => setTopics(topics.filter((x) => x !== t))}
                      className="rounded p-0.5 text-subtle hover:bg-surface-hover hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <div className="flex gap-2 sm:max-w-md">
              <Input
                value={draft}
                maxLength={200}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addTopic();
                  }
                }}
                placeholder="e.g. crypto trading"
                aria-label="New blocked topic"
              />
              <Button onClick={addTopic} disabled={!draft.trim() || topics.length >= 100}>
                <Plus /> Add
              </Button>
            </div>
          )}
          <p className="text-xs text-muted">{topics.length} of 100</p>
        </CardBody>
      </Card>

      {canManage && (
        <div className="sticky bottom-0 -mx-3 flex items-center justify-end gap-3 border-t border-border bg-background/90 px-3 py-3 backdrop-blur sm:-mx-5 sm:px-5 lg:-mx-8 lg:px-8">
          {dirty && <span className="text-xs text-muted">Unsaved changes</span>}
          <Button
            disabled={!dirty || update.isPending}
            onClick={() => {
              setMode(saved.pii_mode);
              setTtl(String(saved.pii_ttl_s));
              setStorePrompts(saved.store_prompts);
              setTopics(saved.blocked_topics);
            }}
          >
            Discard
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={update.isPending}
            disabled={!dirty || Boolean(ttlError)}
          >
            Save changes
          </Button>
        </div>
      )}
    </form>
  );
}
