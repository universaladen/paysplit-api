import type { Tx } from '../db.js';
import { notFound } from '../lib/errors.js';

export const salaryLedgerCode = (userId: string) => `USR:${userId}:SALARY`;
export const walletLedgerCode = (walletId: string) => `WAL:${walletId}`;

export async function salaryLedgerAccountId(tx: Tx, userId: string): Promise<string> {
  const acc = await tx.ledgerAccount.findUnique({ where: { code: salaryLedgerCode(userId) } });
  if (!acc) throw notFound('Salary ledger account');
  return acc.id;
}

/** Postgres transaction-scoped advisory lock keyed by an arbitrary string. */
export async function advisoryLock(tx: Tx, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
