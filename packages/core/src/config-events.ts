import { z } from 'zod';

/**
 * Control plane -> gateways, over Redis pub/sub (§5.2).
 * Messages say *what* changed, never carry secrets: a revoked key is
 * identified by its hash, which is useless without the server pepper.
 */
export const CONFIG_CHANNEL = 'config:changed';

export const configEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('api_key.revoked'), keyHash: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ type: z.literal('team.updated'), teamId: z.string().uuid() }),
  z.object({ type: z.literal('policy.updated'), teamId: z.string().uuid().nullable() }),
  /** A prompt version was added or a label moved (§11.1): gateways reload their prompts. */
  z.object({ type: z.literal('prompt.updated'), teamId: z.string().uuid() }),
]);

export type ConfigEvent = z.infer<typeof configEventSchema>;

export function parseConfigEvent(raw: string): ConfigEvent | undefined {
  try {
    const result = configEventSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
