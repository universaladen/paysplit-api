/**
 * Tiered limits.
 *  Tier 0 - any KYC status other than APPROVED: no outbound money movement at all.
 *  Tier 1 - KYC APPROVED: per-transfer cap and rolling 24h outbound cap (configurable).
 * Wallet allocations are internal and are not counted against outbound limits.
 */
import type { KycStatus } from '@prisma/client';
import type { Config } from '../config.js';
import type { Tx } from '../db.js';
import type { OutboundLimit } from './allocation.js';

export function tierFor(kycStatus: KycStatus): 0 | 1 {
  return kycStatus === 'APPROVED' ? 1 : 0;
}

export async function outboundLimitFor(tx: Tx, config: Config, user: { id: string; kycStatus: KycStatus }): Promise<OutboundLimit> {
  if (tierFor(user.kycStatus) === 0) return { singleTransferMaxKobo: 0n, remainingDailyKobo: 0n };
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const used = await tx.transaction.aggregate({
    where: {
      userId: user.id,
      type: 'BENEFICIARY_TRANSFER',
      status: { notIn: ['FAILED', 'REVERSED'] },
      createdAt: { gte: since },
    },
    _sum: { amountKobo: true },
  });
  const usedKobo = used._sum.amountKobo ?? 0n;
  const left = config.LIMIT_VERIFIED_DAILY_OUTFLOW_KOBO - usedKobo;
  return {
    singleTransferMaxKobo: config.LIMIT_VERIFIED_SINGLE_TRANSFER_KOBO,
    remainingDailyKobo: left > 0n ? left : 0n,
  };
}

export function limitsSummary(config: Config, kycStatus: KycStatus) {
  const tier = tierFor(kycStatus);
  return {
    tier,
    canDisburse: tier === 1,
    singleTransferMaxKobo: tier === 1 ? config.LIMIT_VERIFIED_SINGLE_TRANSFER_KOBO : 0n,
    dailyOutflowMaxKobo: tier === 1 ? config.LIMIT_VERIFIED_DAILY_OUTFLOW_KOBO : 0n,
  };
}
