import type { Queryable } from '@tomato/db';
import type { LabeledPrompt } from './prompt-store';

/**
 * Every label with the version it points at, in ONE query. Only labelled
 * versions: an unlabelled version is not servable by the gateway (the eval
 * runner reads exact versions itself).
 */
export async function loadLabeledPrompts(db: Queryable): Promise<LabeledPrompt[]> {
  const { rows } = await db.query<LabeledPrompt>(
    `SELECT p.team_id AS "teamId", p.name, l.label, v.id AS "versionId", v.version,
            v.template, v.variables, v.config
       FROM platform.prompt_labels l
       JOIN platform.prompts p ON p.id = l.prompt_id
       JOIN platform.prompt_versions v ON v.id = l.version_id`,
  );
  return rows;
}
