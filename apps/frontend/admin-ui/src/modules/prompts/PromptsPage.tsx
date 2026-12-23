import { FileText, Plus } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, errorMessage } from '@/api/client';
import { useScope } from '@/app/scope';
import { TeamRequired } from '@/components/domain/team-required';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input, Textarea } from '@/components/ui/input';
import { useAccess } from '@/modules/auth/useMe';
import { useCreatePrompt, usePrompts } from './api';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function PromptsPage() {
  const scope = useScope();
  const access = useAccess();
  const prompts = usePrompts(scope.teamId);
  const [creating, setCreating] = useState(false);
  const canManage = scope.teamId !== null && access.can(scope.teamId, 'manage');

  return (
    <>
      <PageHeader
        title="Prompts"
        description="Versioned prompt templates. Apps ask for a label (production, staging…); moving the label promotes or rolls back without a deploy."
        actions={
          canManage && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus /> New prompt
            </Button>
          )
        }
      />
      {scope.teamId === null ? (
        <TeamRequired what="Prompts" />
      ) : prompts.isPending ? (
        <Card>
          <SkeletonRows rows={5} />
        </Card>
      ) : prompts.error ? (
        <Card>
          <ErrorState error={prompts.error} onRetry={() => void prompts.refetch()} />
        </Card>
      ) : prompts.data.length === 0 ? (
        <Card>
          <EmptyState
            icon={<FileText />}
            title="No prompts yet"
            description="Create one, add a version, then point the production label at it."
            action={
              canManage && (
                <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
                  <Plus /> New prompt
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {prompts.data.map((p) => (
            <li key={p.id}>
              <Link
                to={`/prompts/${encodeURIComponent(p.name)}${scope.search}`}
                className="group block h-full rounded-xl"
              >
                <Card className="flex h-full flex-col gap-3 p-4 transition-colors group-hover:border-border-strong">
                  <div className="flex items-start gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary-soft-foreground">
                      <FileText className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[13px] font-medium">{p.name}</p>
                      <p className="line-clamp-2 text-[13px] text-muted">
                        {p.description || 'No description'}
                      </p>
                    </div>
                  </div>
                  <div className="mt-auto flex flex-wrap items-center gap-1.5">
                    {Object.keys(p.labels).length === 0 ? (
                      <Badge tone="warning">No label: not served yet</Badge>
                    ) : (
                      Object.entries(p.labels)
                        .sort(([a], [b]) =>
                          a === 'production' ? -1 : b === 'production' ? 1 : a.localeCompare(b),
                        )
                        .map(([label, v]) => (
                          <Badge key={label} tone={label === 'production' ? 'success' : 'info'}>
                            {label} · v{v}
                          </Badge>
                        ))
                    )}
                    <span className="ml-auto text-xs text-subtle">
                      <RelativeTime iso={p.created_at} />
                    </span>
                  </div>
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {scope.teamId && (
        <CreatePromptDialog
          teamId={scope.teamId}
          open={creating}
          onOpenChange={setCreating}
          search={scope.search}
        />
      )}
    </>
  );
}

function CreatePromptDialog({
  teamId,
  open,
  onOpenChange,
  search,
}: {
  teamId: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  search: string;
}) {
  const create = useCreatePrompt(teamId);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const nameError =
    name && !NAME.test(name) ? 'Lower-case letters, digits, “.”, “_” or “-”, up to 64.' : null;
  const serverError =
    create.error instanceof ApiError && create.error.code === 'prompt_exists'
      ? 'A prompt with this name already exists.'
      : create.error
        ? errorMessage(create.error)
        : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name || nameError) return;
    create.mutate(
      { name, description: description.trim() },
      {
        onSuccess: (r) => {
          onOpenChange(false);
          setName('');
          setDescription('');
          navigate(`/prompts/${encodeURIComponent(r.prompt.name)}${search}`);
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) create.reset();
        onOpenChange(o);
      }}
    >
      <DialogContent
        title="New prompt"
        description={'Apps ask for it by name: "prompt": {"name": …, "label": "production"}.'}
        footer={
          <>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button
              type="submit"
              form="new-prompt"
              variant="primary"
              loading={create.isPending}
              disabled={!name || Boolean(nameError)}
            >
              Create prompt
            </Button>
          </>
        }
      >
        <form id="new-prompt" onSubmit={submit} className="flex flex-col gap-4">
          <Field label="Name" error={nameError ?? serverError}>
            {(p) => (
              <Input
                {...p}
                className="font-mono"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase().trim())}
                placeholder="refund-assistant"
              />
            )}
          </Field>
          <Field label="Description" optional>
            {(p) => (
              <Textarea
                {...p}
                maxLength={500}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            )}
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
