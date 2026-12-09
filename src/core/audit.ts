import type { Prisma } from '@prisma/client';
import type { Db, Tx } from '../db.js';

export interface AuditInput {
  actorId: string | null;
  actorRole: 'USER' | 'ADMIN' | 'SYSTEM' | 'PROVIDER';
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

/** Append an audit record. Metadata must never contain secrets or raw PII. */
export async function audit(db: Db | Tx, a: AuditInput): Promise<void> {
  await db.auditLog.create({
    data: {
      actorId: a.actorId,
      actorRole: a.actorRole,
      action: a.action,
      targetType: a.targetType ?? null,
      targetId: a.targetId ?? null,
      metadata: (a.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      ip: a.ip ?? null,
    },
  });
}
