import { Errors, parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { uuidParam } from '../teams/teams.validator';
import { toPromotionDto, toPromptDto, toVersionDto, toVersionSummaryDto } from './prompts.dto';
import type { PromptsService } from './prompts.service';
import {
  createPromptBody,
  createVersionBody,
  labelParams,
  moveLabelBody,
  promptParams,
  versionParams,
} from './prompts.validator';

/** Admin API of the prompt registry (§11.1). A malformed path segment is a 404, like an unknown one. */
export class PromptsController {
  constructor(private readonly prompts: PromptsService) {}

  create = async (req: Request, res: Response) => {
    const teamId = paramsOf(uuidParam, req).id;
    const body = parseRequest(createPromptBody, req.body ?? {});
    res
      .status(201)
      .json({ prompt: toPromptDto(await this.prompts.create(teamId, body, actorOf(req))) });
  };

  list = async (req: Request, res: Response) => {
    const rows = await this.prompts.list(paramsOf(uuidParam, req).id);
    res.json({ data: rows.map((r) => toPromptDto(r.prompt, r.labels)) });
  };

  get = async (req: Request, res: Response) => {
    const p = paramsOf(promptParams, req);
    const { prompt, labels, versions, promotions } = await this.prompts.get(p.id, p.name);
    res.json({
      prompt: toPromptDto(prompt, labels),
      versions: versions.map(toVersionSummaryDto),
      promotions: promotions.map(toPromotionDto),
    });
  };

  createVersion = async (req: Request, res: Response) => {
    const p = paramsOf(promptParams, req);
    const body = parseRequest(createVersionBody, req.body ?? {});
    const version = await this.prompts.createVersion(p.id, p.name, body, actorOf(req));
    res.status(201).json({ version: toVersionDto(version) });
  };

  getVersion = async (req: Request, res: Response) => {
    const p = paramsOf(versionParams, req);
    const { version, labels } = await this.prompts.getVersion(p.id, p.name, p.version);
    res.json({ version: toVersionDto(version, labels) });
  };

  /** PUT …/labels/:label {version, reason, eval_run_id?}: promote or roll back. */
  moveLabel = async (req: Request, res: Response) => {
    const p = paramsOf(labelParams, req);
    const body = parseRequest(moveLabelBody, req.body ?? {});
    const { labels, changed } = await this.prompts.moveLabel(
      p.id,
      p.name,
      p.label,
      { version: body.version, reason: body.reason, evalRunId: body.eval_run_id },
      actorOf(req),
    );
    res.json({
      label: p.label,
      version: body.version,
      changed,
      labels: Object.fromEntries(labels.map((l) => [l.label, l.version])),
    });
  };
}

/** Path parameters: anything outside the pattern cannot exist, so 404. */
export function paramsOf<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const parsed = schema.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound();
  return parsed.data;
}

export function actorOf(req: Request): string {
  return req.actor ?? 'unknown';
}
