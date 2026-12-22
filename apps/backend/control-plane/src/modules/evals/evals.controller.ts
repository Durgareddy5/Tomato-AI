import { parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import { actorOf, paramsOf } from '../prompts/prompts.controller';
import { uuidParam } from '../teams/teams.validator';
import {
  toCaseDto,
  toCellDto,
  toDatasetDto,
  toDatasetVersionDto,
  toResultDto,
  toRunDto,
} from './evals.dto';
import type { EvalsService } from './evals.service';
import {
  createDatasetBody,
  createDatasetVersionBody,
  createRunBody,
  datasetParams,
  datasetVersionParams,
  resultsQuery,
  runParams,
} from './evals.validator';

/** Admin API for datasets and eval runs (§11.2). */
export class EvalsController {
  constructor(private readonly evals: EvalsService) {}

  createDataset = async (req: Request, res: Response) => {
    const teamId = paramsOf(uuidParam, req).id;
    const body = parseRequest(createDatasetBody, req.body ?? {});
    const dataset = await this.evals.createDataset(teamId, body, actorOf(req));
    res.status(201).json({ dataset: toDatasetDto(dataset) });
  };

  listDatasets = async (req: Request, res: Response) => {
    const rows = await this.evals.listDatasets(paramsOf(uuidParam, req).id);
    res.json({ data: rows.map(toDatasetDto) });
  };

  getDataset = async (req: Request, res: Response) => {
    const p = paramsOf(datasetParams, req);
    const { dataset, versions } = await this.evals.getDataset(p.id, p.name);
    res.json({ dataset: toDatasetDto(dataset), versions: versions.map(toDatasetVersionDto) });
  };

  createDatasetVersion = async (req: Request, res: Response) => {
    const p = paramsOf(datasetParams, req);
    const body = parseRequest(createDatasetVersionBody, req.body ?? {});
    const version = await this.evals.createDatasetVersion(p.id, p.name, body, actorOf(req));
    res.status(201).json({ version: toDatasetVersionDto(version) });
  };

  getDatasetVersion = async (req: Request, res: Response) => {
    const p = paramsOf(datasetVersionParams, req);
    const { version, cases } = await this.evals.getDatasetVersion(p.id, p.name, p.version);
    res.json({ version: toDatasetVersionDto(version), cases: cases.map(toCaseDto) });
  };

  createRun = async (req: Request, res: Response) => {
    const teamId = paramsOf(uuidParam, req).id;
    const body = parseRequest(createRunBody, req.body ?? {});
    const run = await this.evals.createRun(
      teamId,
      {
        prompt: body.prompt,
        versions: body.versions,
        models: body.models,
        dataset: body.dataset,
        datasetVersion: body.dataset_version,
      },
      actorOf(req),
    );
    res.status(201).json({ run: toRunDto(run) });
  };

  listRuns = async (req: Request, res: Response) => {
    const runs = await this.evals.listRuns(paramsOf(uuidParam, req).id);
    res.json({ data: runs.map(toRunDto) });
  };

  /** The run with its comparison table. */
  getRun = async (req: Request, res: Response) => {
    const p = paramsOf(runParams, req);
    const { run, cells } = await this.evals.getRun(p.id, p.runId);
    res.json({ run: toRunDto(run), comparison: cells.map(toCellDto) });
  };

  /** Per-case results, optionally for one version and/or model (?version=2&model=…). */
  listResults = async (req: Request, res: Response) => {
    const p = paramsOf(runParams, req);
    const q = parseRequest(resultsQuery, req.query);
    const { results } = await this.evals.listResults(p.id, p.runId, q);
    res.json({ data: results.map(toResultDto) });
  };
}
