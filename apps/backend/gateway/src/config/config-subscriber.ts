import { CONFIG_CHANNEL, parseConfigEvent, type ConfigEvent } from '@tomato/core';
import { createRedis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { AuthService } from '../modules/auth/auth.service';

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
 */
export class ConfigSubscriber {
  private readonly redis;
  private connectedBefore = false;

  constructor(
    redisUrl: string,
    private readonly auth: AuthService,
    private readonly logger: Logger,
  ) {
    this.redis = createRedis({ url: redisUrl, name: 'gateway-config-subscriber', logger });
    this.redis.on('ready', () => {
      if (this.connectedBefore) {
        this.auth.clear();
        this.logger.warn('config subscriber reconnected; auth cache cleared to resync');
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
        break; // routing policies are cached from Phase 3
    }
    this.logger.info({ event: event.type }, 'config change applied');
  }

  async close(): Promise<void> {
    await this.redis.quit().catch(() => undefined);
  }
}
