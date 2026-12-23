import type {
  Promotion,
  Prompt,
  PromptLabel,
  PromptVersion,
  PromptVersionSummary,
} from './prompts.model';

/** API shapes (snake_case, like the rest of the admin API). */
export const toPromptDto = (p: Prompt, labels: readonly PromptLabel[] = []) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  created_at: p.createdAt.toISOString(),
  /** label -> version number, e.g. {"production": 2, "staging": 3}. */
  labels: Object.fromEntries(labels.map((l) => [l.label, l.version])),
});

export const toVersionSummaryDto = (v: PromptVersionSummary) => ({
  version: v.version,
  message: v.message,
  author: v.author,
  author_name: v.authorName ?? null,
  created_at: v.createdAt.toISOString(),
});

export const toVersionDto = (v: PromptVersion, labels: readonly PromptLabel[] = []) => ({
  id: v.id,
  version: v.version,
  template: v.template,
  variables: v.variables,
  config: v.config,
  message: v.message,
  author: v.author,
  created_at: v.createdAt.toISOString(),
  labels: labels.filter((l) => l.versionId === v.id).map((l) => l.label),
});

export const toPromotionDto = (p: Promotion) => ({
  label: p.label,
  from_version: p.fromVersion,
  to_version: p.toVersion,
  eval_run_id: p.evalRunId,
  reason: p.reason,
  actor: p.actor,
  actor_name: p.actorName ?? null,
  at: p.at.toISOString(),
});
