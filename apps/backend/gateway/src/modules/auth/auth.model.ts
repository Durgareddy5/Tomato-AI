import type { GuardrailPolicy, TeamCachePolicy } from '@tomato/core';
import type { TeamBudgets } from '../../billing/budget-limits';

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
  /** The team's budget limits, cached with the key (no Postgres on the hot path). */
  budgets: TeamBudgets;
  /** The team's guardrail policy (§8), cached with the key the same way. */
  guardrails: GuardrailPolicy;
  /** The team's semantic-cache defaults and per-route rules (§9.1), the same way. */
  cache: TeamCachePolicy;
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
  budgets: TeamBudgets;
  guardrails: GuardrailPolicy;
  cache: TeamCachePolicy;
}
