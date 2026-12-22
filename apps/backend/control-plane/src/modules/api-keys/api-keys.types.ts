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

/** Never includes the hash; the raw key exists only in the create response. */
export interface ApiKeyDto {
  id: string;
  team_id: string;
  name: string;
  prefix: string;
  rpm: number;
  status: ApiKeyStatus;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export const toApiKeyDto = (k: ApiKey): ApiKeyDto => ({
  id: k.id,
  team_id: k.teamId,
  name: k.name,
  prefix: k.prefix,
  rpm: k.rpm,
  status: k.status,
  last_used_at: k.lastUsedAt?.toISOString() ?? null,
  created_at: k.createdAt.toISOString(),
  revoked_at: k.revokedAt?.toISOString() ?? null,
});
