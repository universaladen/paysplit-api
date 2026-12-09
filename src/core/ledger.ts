/**
 * Double-entry ledger. Append-only: entries are never updated or deleted (a DB trigger
 * also rejects UPDATE/DELETE on postings). Corrections are new entries (reversals).
 *
 * Sign convention: posting.amountKobo > 0 is a CREDIT, < 0 is a DEBIT. Every journal
 * entry sums to zero. User accounts (salary, wallets) are liabilities of the platform,
 * so their balance is the plain sum of their postings.
 */
import type { JournalType, LedgerAccountType } from '@prisma/client';
import type { Tx } from '../db.js';

export const SYSTEM_ACCOUNTS = {
  PROVIDER_SETTLEMENT: 'SYS:PROVIDER_SETTLEMENT',
  PAYOUT_CLEARING: 'SYS:PAYOUT_CLEARING',
  PAYOUTS_SETTLED: 'SYS:PAYOUTS_SETTLED',
} as const;

const SYSTEM_TYPES: Record<string, LedgerAccountType> = {
  [SYSTEM_ACCOUNTS.PROVIDER_SETTLEMENT]: 'SYS_PROVIDER_SETTLEMENT',
  [SYSTEM_ACCOUNTS.PAYOUT_CLEARING]: 'SYS_PAYOUT_CLEARING',
  [SYSTEM_ACCOUNTS.PAYOUTS_SETTLED]: 'SYS_PAYOUTS_SETTLED',
};

export async function systemAccountId(tx: Tx, code: keyof typeof SYSTEM_ACCOUNTS): Promise<string> {
  const c = SYSTEM_ACCOUNTS[code];
  const acc = await tx.ledgerAccount.upsert({
    where: { code: c },
    update: {},
    create: { code: c, type: SYSTEM_TYPES[c]!, name: c },
  });
  return acc.id;
}

export interface PostingInput {
  accountId: string;
  amountKobo: bigint;
}

export async function postJournal(
  tx: Tx,
  input: {
    reference: string;
    type: JournalType;
    userId: string | null;
    description: string;
    postings: PostingInput[];
    metadata?: Record<string, unknown>;
  },
): Promise<string> {
  if (input.postings.length < 2) throw new Error('journal needs at least two postings');
  const sum = input.postings.reduce((s, p) => s + p.amountKobo, 0n);
  if (sum !== 0n) throw new Error(`unbalanced journal ${input.reference}: sum=${sum}`);
  if (input.postings.some((p) => p.amountKobo === 0n)) throw new Error('zero-amount posting');

  const entry = await tx.journalEntry.create({
    data: {
      reference: input.reference,
      type: input.type,
      userId: input.userId,
      description: input.description,
      metadata: (input.metadata ?? undefined) as never,
      postings: { create: input.postings.map((p) => ({ accountId: p.accountId, amountKobo: p.amountKobo })) },
    },
  });
  return entry.id;
}

/** Double-entry transfer of `amount` from one account to another. */
export function move(fromAccountId: string, toAccountId: string, amountKobo: bigint): PostingInput[] {
  if (amountKobo <= 0n) throw new Error('move amount must be positive');
  return [
    { accountId: fromAccountId, amountKobo: -amountKobo },
    { accountId: toAccountId, amountKobo },
  ];
}

export async function balanceOf(tx: Tx, accountId: string): Promise<bigint> {
  const r = await tx.ledgerPosting.aggregate({ where: { accountId }, _sum: { amountKobo: true } });
  return r._sum.amountKobo ?? 0n;
}

export async function balancesOf(tx: Tx, accountIds: string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>(accountIds.map((id) => [id, 0n]));
  if (accountIds.length === 0) return out;
  const rows = await tx.ledgerPosting.groupBy({
    by: ['accountId'],
    where: { accountId: { in: accountIds } },
    _sum: { amountKobo: true },
  });
  for (const r of rows) out.set(r.accountId, r._sum.amountKobo ?? 0n);
  return out;
}

/** Row lock on a ledger account: serializes all money movement for that account. */
export async function lockAccount(tx: Tx, accountId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM ledger_accounts WHERE id = ${accountId} FOR UPDATE`;
}

export async function createUserAccount(
  tx: Tx,
  input: { userId: string; type: 'USER_SALARY' | 'USER_WALLET'; code: string; name: string },
): Promise<string> {
  const acc = await tx.ledgerAccount.create({
    data: { userId: input.userId, type: input.type, code: input.code, name: input.name },
  });
  return acc.id;
}

/** Global invariant check: all postings sum to zero and no account has drifted. */
export async function trialBalance(tx: Tx): Promise<{ totalKobo: bigint; balanced: boolean }> {
  const r = await tx.ledgerPosting.aggregate({ _sum: { amountKobo: true } });
  const total = r._sum.amountKobo ?? 0n;
  return { totalKobo: total, balanced: total === 0n };
}
