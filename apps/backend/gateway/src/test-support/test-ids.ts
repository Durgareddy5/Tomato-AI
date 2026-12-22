import { createHash, randomBytes, randomUUID } from 'node:crypto';

/**
 * Test team and key ids are real UUIDs (the ledger columns and the usage
 * events require them) that start with this block. Production ids are UUID
 * v7, whose first 48 bits are a millisecond timestamp: an id starting with
 * `eeeeeeee` would be dated after the year 10,000, so test keys can be
 * found and deleted by this prefix (e.g. `budget:eeeeeeee-*`) without
 * touching real data.
 */
export const TEST_UUID_PREFIX = 'eeeeeeee';

/**
 * Random per test FILE: vitest runs each file in its own isolated worker,
 * so this module (and this value) is created once per file. Integration
 * suites share one Redis and run in parallel; each deletes only the keys
 * of its own file (`budget:${TEST_SCOPE}-*`), never another suite's while
 * that one is still running. (Two files draw the same tag with chance
 * 1 in 65,536.)
 */
export const TEST_FILE_TAG = randomBytes(2).toString('hex');

/** The start of every test UUID this file creates: `eeeeeeee-<tag>`. */
export const TEST_SCOPE = `${TEST_UUID_PREFIX}-${TEST_FILE_TAG}`;

/** A random v4 UUID with the test prefix and this file's tag. */
export const testUuid = (): string => `${TEST_SCOPE}${randomUUID().slice(13)}`;

/** A request id of this file: `test-<tag>-<uuid>` (settle markers are keyed on it). */
export const testRequestId = (): string => `test-${TEST_FILE_TAG}-${randomUUID()}`;

/** The same UUID for the same name, every run (v5-style layout, SHA-256 based). */
export function namedTestUuid(name: string): string {
  const h = createHash('sha256').update(name).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${TEST_UUID_PREFIX}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
