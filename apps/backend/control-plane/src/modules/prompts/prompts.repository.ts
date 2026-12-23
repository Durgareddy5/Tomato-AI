import { newId, type PromptConfig, type PromptVariable } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import type {
  Promotion,
  Prompt,
  PromptLabel,
  PromptVersion,
  PromptVersionSummary,
} from './prompts.model';

const PROMPT = `id, team_id AS "teamId", name, description, created_at AS "createdAt"`;
const VERSION = `id, prompt_id AS "promptId", version, template, variables, config, message,
                 author, created_at AS "createdAt"`;

export const promptsRepository = {
  async insert(
    db: Queryable,
    p: { teamId: string; name: string; description: string },
  ): Promise<Prompt> {
    const { rows } = await db.query<Prompt>(
      `INSERT INTO platform.prompts (id, team_id, name, description) VALUES ($1, $2, $3, $4)
       RETURNING ${PROMPT}`,
      [newId(), p.teamId, p.name, p.description],
    );
    return rows[0]!;
  },

  async list(db: Queryable, teamId: string): Promise<Prompt[]> {
    const { rows } = await db.query<Prompt>(
      `SELECT ${PROMPT} FROM platform.prompts WHERE team_id = $1 ORDER BY name`,
      [teamId],
    );
    return rows;
  },

  /** `forUpdate` serializes version numbering and label moves of one prompt. */
  async findByName(
    db: Queryable,
    teamId: string,
    name: string,
    forUpdate = false,
  ): Promise<Prompt | undefined> {
    const { rows } = await db.query<Prompt>(
      `SELECT ${PROMPT} FROM platform.prompts WHERE team_id = $1 AND name = $2${forUpdate ? ' FOR UPDATE' : ''}`,
      [teamId, name],
    );
    return rows[0];
  },

  /** The next version number; call with the prompt row locked. */
  async insertVersion(
    db: Queryable,
    v: {
      promptId: string;
      template: string;
      variables: PromptVariable[];
      config: PromptConfig;
      message: string;
      author: string;
    },
  ): Promise<PromptVersion> {
    const { rows } = await db.query<PromptVersion>(
      `INSERT INTO platform.prompt_versions (id, prompt_id, version, template, variables, config, message, author)
       VALUES ($1, $2,
               (SELECT coalesce(max(version), 0) + 1 FROM platform.prompt_versions WHERE prompt_id = $2),
               $3, $4, $5, $6, $7)
       RETURNING ${VERSION}`,
      [
        newId(),
        v.promptId,
        v.template,
        JSON.stringify(v.variables),
        JSON.stringify(v.config),
        v.message,
        v.author,
      ],
    );
    return rows[0]!;
  },

  async listVersions(db: Queryable, promptId: string): Promise<PromptVersionSummary[]> {
    const { rows } = await db.query<PromptVersionSummary>(
      // The author is a user id or a script name: the name, when it is a user, for the console.
      `SELECT v.id, v.version, v.message, v.author, u.name AS "authorName",
              v.created_at AS "createdAt"
         FROM platform.prompt_versions v
         LEFT JOIN platform.users u ON u.id::text = v.author
        WHERE v.prompt_id = $1 ORDER BY v.version DESC`,
      [promptId],
    );
    return rows;
  },

  async findVersion(
    db: Queryable,
    promptId: string,
    version: number,
  ): Promise<PromptVersion | undefined> {
    const { rows } = await db.query<PromptVersion>(
      `SELECT ${VERSION} FROM platform.prompt_versions WHERE prompt_id = $1 AND version = $2`,
      [promptId, version],
    );
    return rows[0];
  },

  async findVersionsByNumber(
    db: Queryable,
    promptId: string,
    versions: readonly number[],
  ): Promise<PromptVersion[]> {
    const { rows } = await db.query<PromptVersion>(
      `SELECT ${VERSION} FROM platform.prompt_versions
        WHERE prompt_id = $1 AND version = ANY($2::int[]) ORDER BY version`,
      [promptId, versions],
    );
    return rows;
  },

  async listLabels(db: Queryable, promptId: string): Promise<PromptLabel[]> {
    const { rows } = await db.query<PromptLabel>(
      `SELECT l.label, l.version_id AS "versionId", v.version, l.updated_at AS "updatedAt"
         FROM platform.prompt_labels l
         JOIN platform.prompt_versions v ON v.id = l.version_id
        WHERE l.prompt_id = $1 ORDER BY l.label`,
      [promptId],
    );
    return rows;
  },

  /** Points the label at the version (creating it if new). */
  async setLabel(db: Queryable, promptId: string, label: string, versionId: string): Promise<void> {
    await db.query(
      `INSERT INTO platform.prompt_labels (prompt_id, label, version_id) VALUES ($1, $2, $3)
       ON CONFLICT (prompt_id, label) DO UPDATE SET version_id = EXCLUDED.version_id`,
      [promptId, label, versionId],
    );
  },

  async insertPromotion(
    db: Queryable,
    p: {
      promptId: string;
      label: string;
      fromVersionId: string | null;
      toVersionId: string;
      evalRunId: string | null;
      reason: string;
      actor: string;
    },
  ): Promise<void> {
    await db.query(
      `INSERT INTO platform.prompt_promotions
         (id, prompt_id, label, from_version_id, to_version_id, eval_run_id, reason, actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        newId(),
        p.promptId,
        p.label,
        p.fromVersionId,
        p.toVersionId,
        p.evalRunId,
        p.reason,
        p.actor,
      ],
    );
  },

  async listPromotions(db: Queryable, promptId: string, limit = 50): Promise<Promotion[]> {
    const { rows } = await db.query<Promotion>(
      `SELECT p.id, p.label, f.version AS "fromVersion", t.version AS "toVersion",
              p.eval_run_id AS "evalRunId", p.reason, p.actor, u.name AS "actorName", p.at
         FROM platform.prompt_promotions p
         LEFT JOIN platform.users u ON u.id::text = p.actor
         LEFT JOIN platform.prompt_versions f ON f.id = p.from_version_id
         JOIN platform.prompt_versions t ON t.id = p.to_version_id
        WHERE p.prompt_id = $1
        ORDER BY p.at DESC, p.id
        LIMIT $2`,
      [promptId, limit],
    );
    return rows;
  },
};
