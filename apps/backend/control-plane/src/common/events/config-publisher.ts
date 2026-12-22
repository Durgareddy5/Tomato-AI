import { CONFIG_CHANNEL, type ConfigEvent } from '@tomato/core';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';

/**
 * Tells every gateway that configuration changed (§5.2). Called only after
 * the database transaction committed, so a gateway that reloads always sees
 * the new state.
 *
 * If Redis is down the change is still saved; gateways pick it up when their
 * 60 s cache TTL expires. Publishing never fails the admin request.
 */
export class ConfigPublisher {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  async publish(event: ConfigEvent): Promise<void> {
    try {
      const receivers = await this.redis.publish(CONFIG_CHANNEL, JSON.stringify(event));
      this.logger.info({ event: event.type, receivers }, 'config change published');
    } catch (error) {
      this.logger.warn(
        { err: error, event: event.type },
        'config publish failed; gateways converge via TTL',
      );
    }
  }
}
