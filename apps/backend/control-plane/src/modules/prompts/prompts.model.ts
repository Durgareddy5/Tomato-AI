import type { PromptConfig, PromptVariable } from '@tomato/core';

/** Row shapes of the prompt registry (infra/migrations/011_prompts_evals.sql). */
export interface Prompt {
  id: string;
  teamId: string;
  name: string;
  description: string;
  createdAt: Date;
}

export interface PromptVersion {
  id: string;
  promptId: string;
  version: number;
  template: string;
  variables: PromptVariable[];
  config: PromptConfig;
  message: string;
  author: string;
  createdAt: Date;
}

/** A version without its body: for lists. */
export type PromptVersionSummary = Pick<
  PromptVersion,
  'id' | 'version' | 'message' | 'author' | 'createdAt'
> & {
  /** The author's name when the author is a console user; null for scripts and the admin token. */
  authorName?: string | null;
};

export interface PromptLabel {
  label: string;
  versionId: string;
  version: number;
  updatedAt: Date;
}

export interface Promotion {
  id: string;
  label: string;
  fromVersion: number | null;
  toVersion: number;
  evalRunId: string | null;
  reason: string;
  actor: string;
  /** The actor's name when the actor is a console user. */
  actorName?: string | null;
  at: Date;
}
