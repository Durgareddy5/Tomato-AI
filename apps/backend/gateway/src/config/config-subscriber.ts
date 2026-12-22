import { CONFIG_CHANNEL, parseConfigEvent, type ConfigEvent } from '@tomato/core';
import { createRedis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { AuthService } from '../modules/auth/auth.service';
import type { PromptStore } from '../prompts/prompt-store';
import type { PolicyStore } from '../routing/policy-store';

/**
 * Listens on `config:changed` and applies changes to in-memory config (§5.2).
 *
 * - Needs its own Redis connection: a connection in subscribe mode cannot
 *   run normal commands.
 * - Not fail-fast: unlike hot-path commands, this connection should keep
 *   reconnecting in the background forever.
 * - Pub/sub is fire-and-forget: messages published while we are
 *   disconnected are lost. So after every *re*connect the auth cache is
 *   cleared and rebuilt from Postgres on demand. Combined with the 60 s TTL,
 *   a revoked key can never stay usable because a message was missed.
 *   Routing policies and prompt labels are reloaded for the same reason.
 */
export class ConfigSubscriber {
  private readonly redis;
  private connectedBefore = false;

  constructor(
    redisUrl: string,
    private readonly auth: AuthService,
    private readonly policies: PolicyStore,
    private readonly logger: Logger,
    private readonly prompts?: PromptStore,
  ) {
    this.redis = createRedis({ url: redisUrl, name: 'gateway-config-subscriber', logger });
    this.redis.on('ready', () => {
      if (this.connectedBefore) {
        this.auth.clear();
        this.reloadPolicies();
        this.reloadPrompts();
        this.logger.warn(
          'config subscriber reconnected; auth cache cleared, policies and prompts reloading',
        );
      }
      this.connectedBefore = true;
    });
    this.redis.on('message', (channel: string, message: string) => {
      if (channel !== CONFIG_CHANNEL) return;
      const event = parseConfigEvent(message);
      if (!event) {
        this.logger.warn({ channel }, 'ignored malformed config event');
        return;
      }
      this.apply(event);
    });
  }

  async start(): Promise<void> {
    await this.redis.subscribe(CONFIG_CHANNEL);
  }

  apply(event: ConfigEvent): void {
    switch (event.type) {
      case 'api_key.revoked':
        this.auth.evict(event.keyHash);
        break;
      case 'team.updated':
        this.auth.evictTeam(event.teamId);
        break;
      case 'policy.updated':
        this.reloadPolicies(); // policies are few: reload all rather than patch one
        break;
      case 'prompt.updated':
        this.reloadPrompts(); // labels are few too: one query reloads them all
        break;
    }
    this.logger.info({ event: event.type }, 'config change applied');
  }

  /** A failed reload keeps the previous policies in use (PolicyStore swaps atomically). */
  private reloadPolicies(): void {
    this.policies
      .reload()
      .catch((error: unknown) =>
        this.logger.error({ err: error }, 'routing policy reload failed; keeping previous'),
      );
  }

  /** A failed reload keeps the previous labels (PromptStore swaps atomically). */
  private reloadPrompts(): void {
    this.prompts
      ?.reload()
      .catch((error: unknown) =>
        this.logger.error({ err: error }, 'prompt reload failed; keeping previous'),
      );
  }

  async close(): Promise<void> {
    await this.redis.quit().catch(() => undefined);
  }
}
