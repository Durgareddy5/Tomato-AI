import { createHash, randomUUID } from 'node:crypto';

/**
 * Test team and key ids are real UUIDs (the ledger columns and the usage
 * events require them) that start with this block. Production ids are UUID
 * v7, whose first 48 bits are a millisecond timestamp: an id starting with
 * `eeeeeeee` would be dated after the year 10,000, so test keys can be
 * found and deleted by this prefix (e.g. `budget:eeeeeeee-*`) without
 * touching real data.
 */
export const TEST_UUID_PREFIX = 'eeeeeeee';

/** A random v4 UUID with the test prefix. */
export const testUuid = (): string => `${TEST_UUID_PREFIX}${randomUUID().slice(8)}`;

/** The same UUID for the same name, every run (v5-style layout, SHA-256 based). */
export function namedTestUuid(name: string): string {
  const h = createHash('sha256').update(name).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${TEST_UUID_PREFIX}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
