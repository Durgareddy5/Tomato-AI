import type { PromptConfig, PromptVariable } from '@tomato/core';
import type { Logger } from '@tomato/observability';

/** A label of a team's prompt, resolved to the version it points at (§11.1). */
export interface LabeledPrompt {
  teamId: string;
  name: string;
  label: string;
  versionId: string;
  version: number;
  template: string;
  variables: PromptVariable[];
  config: PromptConfig;
}

export type PromptLoader = () => Promise<LabeledPrompt[]>;

const keyOf = (teamId: string, name: string, label: string) => `${teamId}|${name}|${label}`;

/**
 * Every labelled prompt version, in memory (§5.2, §11.1): rendering never
 * queries Postgres on the hot path.
 *
 * - A reload replaces the whole map in one assignment, so a request sees
 *   the old set or the new one, never a mix.
 * - A failed reload keeps the last good set.
 * - A reload asked for while one is running runs again when that one ends:
 *   the running read may have started before the change was committed, so
 *   sharing its result (as PolicyStore does) could miss the change.
 * - `start()` also refreshes every `refreshMs`: pub/sub is fire-and-forget,
 *   so a lost `prompt.updated` costs at most that long.
 */
export class PromptStore {
  private prompts = new Map<string, LabeledPrompt>();
  private running: Promise<void> | undefined;
  private again = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly load: PromptLoader,
    private readonly logger?: Logger,
    private readonly refreshMs = 60_000,
  ) {}

  /** The first load must succeed: a gateway that cannot see prompts must not serve them. */
  async init(): Promise<void> {
    await this.reload();
  }

  start(): void {
    this.timer ??= setInterval(() => {
      this.reload().catch((error: unknown) =>
        this.logger?.error({ err: error }, 'prompt refresh failed; keeping previous'),
      );
    }, this.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Resolves when a read that started after this call has been applied (or rejects with its error). */
  reload(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      const list = await this.load();
      const next = new Map<string, LabeledPrompt>();
      for (const p of list) next.set(keyOf(p.teamId, p.name, p.label), p);
      this.prompts = next;
      this.logger?.info({ prompts: next.size }, 'prompt labels loaded');
    } while (this.again);
  }

  resolve(teamId: string, name: string, label: string): LabeledPrompt | undefined {
    return this.prompts.get(keyOf(teamId, name, label));
  }

  get size(): number {
    return this.prompts.size;
  }
}
