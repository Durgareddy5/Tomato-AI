/**
 * API key entity: one row of `platform.api_keys` (infra/migrations/002_tenancy.sql).
 * Holds the key's HMAC hash, never the raw key.
 */
export type ApiKeyStatus = 'active' | 'revoked';

export interface ApiKey {
  id: string;
  teamId: string;
  name: string;
  keyHash: string;
  prefix: string;
  rpm: number;
  status: ApiKeyStatus;
  lastUsedAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}
