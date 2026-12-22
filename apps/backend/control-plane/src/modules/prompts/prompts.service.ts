import { Errors, templateProblems, type PromptConfig, type PromptVariable } from '@tomato/core';
import { withTransaction, type PgPool, type Queryable } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import { evalsRepository } from '../evals/evals.repository';
import { teamsRepository } from '../teams/teams.repository';
import type { Prompt, PromptLabel, PromptVersion } from './prompts.model';
import { promptsRepository } from './prompts.repository';

/**
 * The prompt registry (docs/ARCHITECTURE.md §11.1): prompts owned by a
 * team, immutable versions, and labels that point at versions. Every change
 * is one transaction with its audit entry, then `prompt.updated`, so every
 * gateway reloads the labels it renders from.
 */
export class PromptsService {
  constructor(
    private readonly pool: PgPool,
    private readonly publisher: ConfigPublisher,
  ) {}

  async create(
    teamId: string,
    input: { name: string; description: string },
    actor: string,
  ): Promise<Prompt> {
    try {
      return await withTransaction(this.pool, async (db) => {
        await this.teamOrThrow(db, teamId);
        const prompt = await promptsRepository.insert(db, { teamId, ...input });
        await writeAudit(db, {
          actor,
          teamId,
          action: 'prompt.create',
          entity: 'prompt',
          entityId: prompt.id,
          after: { name: prompt.name, description: prompt.description },
        });
        return prompt;
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw Errors.invalidRequest(
          `A prompt named "${input.name}" already exists in this team.`,
          'name',
          'prompt_exists',
        );
      }
      throw error;
    }
  }

  async list(teamId: string): Promise<Array<{ prompt: Prompt; labels: PromptLabel[] }>> {
    await this.teamOrThrow(this.pool, teamId);
    const prompts = await promptsRepository.list(this.pool, teamId);
    return Promise.all(
      prompts.map(async (prompt) => ({
        prompt,
        labels: await promptsRepository.listLabels(this.pool, prompt.id),
      })),
    );
  }

  /** The prompt, its labels, its versions (newest first) and the promotion history. */
  async get(teamId: string, name: string) {
    const prompt = await this.promptOrThrow(this.pool, teamId, name);
    const [labels, versions, promotions] = await Promise.all([
      promptsRepository.listLabels(this.pool, prompt.id),
      promptsRepository.listVersions(this.pool, prompt.id),
      promptsRepository.listPromotions(this.pool, prompt.id),
    ]);
    return { prompt, labels, versions, promotions };
  }

  async getVersion(teamId: string, name: string, version: number) {
    const prompt = await this.promptOrThrow(this.pool, teamId, name);
    const v = await promptsRepository.findVersion(this.pool, prompt.id, version);
    if (!v)
      throw Errors.notFound(`Version ${version} of "${name}" not found.`, 'version_not_found');
    return { version: v, labels: await promptsRepository.listLabels(this.pool, prompt.id) };
  }

  /**
   * A new version, numbered after the last one. The template must use
   * exactly its declared variables; nothing points at the version until a
   * label is moved to it, so creating one changes no traffic.
   */
  async createVersion(
    teamId: string,
    name: string,
    input: { template: string; variables: PromptVariable[]; config: PromptConfig; message: string },
    actor: string,
  ): Promise<PromptVersion> {
    const problems = templateProblems(input.template, input.variables);
    if (problems.length > 0) {
      throw Errors.invalidRequest(
        `Invalid template: ${problems.join('; ')}.`,
        'template',
        'invalid_template',
      );
    }
    return withTransaction(this.pool, async (db) => {
      const prompt = await this.promptOrThrow(db, teamId, name, true);
      const version = await promptsRepository.insertVersion(db, {
        promptId: prompt.id,
        ...input,
        author: actor,
      });
      await writeAudit(db, {
        actor,
        teamId,
        action: 'prompt.version.create',
        entity: 'prompt',
        entityId: prompt.id,
        after: { name, version: version.version, message: version.message },
      });
      return version;
    });
  }

  /**
   * Promotion (or rollback): points `label` at `version` and records who,
   * why, and on which eval run the decision was based. A run must belong to
   * this prompt, include the version and have finished. Moving a label to
   * where it already points changes nothing and records nothing.
   */
  async moveLabel(
    teamId: string,
    name: string,
    label: string,
    input: { version: number; reason: string; evalRunId?: string | undefined },
    actor: string,
  ): Promise<{ labels: PromptLabel[]; changed: boolean }> {
    const result = await withTransaction(this.pool, async (db) => {
      const prompt = await this.promptOrThrow(db, teamId, name, true);
      const target = await promptsRepository.findVersion(db, prompt.id, input.version);
      if (!target) {
        throw Errors.invalidRequest(
          `Version ${input.version} of "${name}" does not exist.`,
          'version',
          'version_not_found',
        );
      }
      if (input.evalRunId) await this.checkRun(db, teamId, prompt.id, target.id, input.evalRunId);

      const current = (await promptsRepository.listLabels(db, prompt.id)).find(
        (l) => l.label === label,
      );
      if (current?.versionId === target.id) {
        return { labels: await promptsRepository.listLabels(db, prompt.id), changed: false };
      }
      await promptsRepository.setLabel(db, prompt.id, label, target.id);
      await promptsRepository.insertPromotion(db, {
        promptId: prompt.id,
        label,
        fromVersionId: current?.versionId ?? null,
        toVersionId: target.id,
        evalRunId: input.evalRunId ?? null,
        reason: input.reason,
        actor,
      });
      await writeAudit(db, {
        actor,
        teamId,
        action: 'prompt.label.move',
        entity: 'prompt',
        entityId: prompt.id,
        before: { name, label, version: current?.version ?? null },
        after: {
          name,
          label,
          version: target.version,
          reason: input.reason,
          eval_run_id: input.evalRunId ?? null,
        },
      });
      return { labels: await promptsRepository.listLabels(db, prompt.id), changed: true };
    });
    if (result.changed) await this.publisher.publish({ type: 'prompt.updated', teamId });
    return result;
  }

  private async checkRun(
    db: Queryable,
    teamId: string,
    promptId: string,
    versionId: string,
    runId: string,
  ): Promise<void> {
    const run = await evalsRepository.findRun(db, teamId, runId);
    const bad = (message: string) =>
      Errors.invalidRequest(message, 'eval_run_id', 'invalid_eval_run');
    if (!run) throw bad('That eval run does not exist in this team.');
    if (run.promptId !== promptId) throw bad('That eval run evaluated another prompt.');
    if (!run.promptVersionIds.includes(versionId))
      throw bad('That eval run did not include this version.');
    if (run.status !== 'succeeded')
      throw bad(`That eval run has not succeeded (status: ${run.status}).`);
  }

  private async teamOrThrow(db: Queryable, teamId: string): Promise<void> {
    if (!(await teamsRepository.findById(db, teamId))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
  }

  private async promptOrThrow(
    db: Queryable,
    teamId: string,
    name: string,
    forUpdate = false,
  ): Promise<Prompt> {
    const prompt = await promptsRepository.findByName(db, teamId, name, forUpdate);
    if (!prompt) {
      await this.teamOrThrow(db, teamId);
      throw Errors.notFound(`Prompt "${name}" not found.`, 'prompt_not_found');
    }
    return prompt;
  }
}
