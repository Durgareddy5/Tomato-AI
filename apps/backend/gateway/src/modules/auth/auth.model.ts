/**
 * Auth models. `ApiKeyRecord` is a `platform.api_keys` row joined with its
 * `platform.teams` row (infra/migrations/002_tenancy.sql), as read by the
 * gateway. `AuthContext` is the authenticated caller attached to a request.
 * No DTO file: auth returns no API response of its own.
 */
/** Who is calling: attached to the request after authentication. */
export interface AuthContext {
  keyId: string;
  keyPrefix: string;
  teamId: string;
  teamName: string;
  rpm: number;
}

/** A key as stored, joined with its team. */
export interface ApiKeyRecord {
  keyId: string;
  keyPrefix: string;
  keyStatus: 'active' | 'revoked';
  teamId: string;
  teamName: string;
  teamStatus: 'active' | 'suspended';
  rpm: number;
}
