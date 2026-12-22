import { newId } from '@tomato/core';
import type { Queryable } from '@tomato/db';

export interface AuditEntry {
  actor: string;
  teamId: string | null;
  action: string;
  entity: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
}

/** Append-only (a trigger rejects UPDATE/DELETE). Written in the same transaction as the change. */
export async function writeAudit(db: Queryable, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO platform.audit_logs (id, actor, team_id, action, entity, entity_id, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      newId(),
      entry.actor,
      entry.teamId,
      entry.action,
      entry.entity,
      entry.entityId ?? null,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
    ],
  );
}
