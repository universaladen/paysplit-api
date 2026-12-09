/**
 * Durable Postgres-backed job queue (no Redis needed).
 *  - enqueue() is safe inside a DB transaction: the job only exists if the transaction commits
 *    (transactional outbox), and `dedupeKey` makes enqueueing idempotent.
 *  - Workers claim jobs with FOR UPDATE SKIP LOCKED, so several instances never run the same job.
 *  - Failed jobs retry with exponential backoff up to maxAttempts.
 */
import type { Prisma } from '@prisma/client';
import type { Db, Tx } from '../db.js';

export interface EnqueueOptions {
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export async function enqueue(
  db: Db | Tx,
  type: string,
  payload: Record<string, unknown>,
  opts: EnqueueOptions = {},
): Promise<void> {
  await db.job.createMany({
    data: [
      {
        type,
        payload: payload as Prisma.InputJsonValue,
        dedupeKey: opts.dedupeKey ?? null,
        runAt: opts.runAt ?? new Date(),
        maxAttempts: opts.maxAttempts ?? 8,
      },
    ],
    skipDuplicates: true,
  });
}

interface ClaimedJob {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

export type JobHandler = (payload: Record<string, unknown>, job: { id: string; attempts: number }) => Promise<void>;

export class JobWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private kickRequested = false;

  constructor(
    private readonly db: Db,
    private readonly handlers: Record<string, JobHandler>,
    private readonly log: { error: (o: object, m: string) => void; info: (o: object, m: string) => void },
  ) {}

  start(intervalMs = 2000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.drain(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Ask the worker to run now (e.g. right after a webhook was stored). */
  kick(): void {
    void this.drain();
  }

  async claim(limit: number): Promise<ClaimedJob[]> {
    return this.db.$queryRaw<ClaimedJob[]>`
      UPDATE jobs SET status = 'RUNNING'::"JobStatus", "lockedAt" = now(), attempts = attempts + 1, "updatedAt" = now()
      WHERE id IN (
        SELECT id FROM jobs
        WHERE status = 'QUEUED'::"JobStatus" AND "runAt" <= now()
        ORDER BY "runAt", "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, type, payload, attempts, "maxAttempts"`;
  }

  /** Process until the queue has nothing due. Returns number of jobs processed. */
  async drain(maxBatches = 20): Promise<number> {
    if (this.running) {
      this.kickRequested = true;
      return 0;
    }
    this.running = true;
    let processed = 0;
    try {
      for (let i = 0; i < maxBatches; i++) {
        const jobs = await this.claim(10);
        if (jobs.length === 0) {
          if (!this.kickRequested) break;
          this.kickRequested = false;
          continue;
        }
        for (const job of jobs) {
          await this.runOne(job);
          processed++;
        }
      }
    } catch (err) {
      this.log.error({ err }, 'job worker loop error');
    } finally {
      this.running = false;
    }
    return processed;
  }

  private async runOne(job: ClaimedJob): Promise<void> {
    const handler = this.handlers[job.type];
    try {
      if (!handler) throw new Error(`no handler for job type ${job.type}`);
      await handler(job.payload, { id: job.id, attempts: job.attempts });
      await this.db.job.update({ where: { id: job.id }, data: { status: 'DONE', lockedAt: null, lastError: null } });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const exhausted = job.attempts >= job.maxAttempts;
      const backoffMs = Math.min(2 ** job.attempts * 5_000, 30 * 60_000);
      this.log.error({ jobId: job.id, type: job.type, attempts: job.attempts, err: message }, 'job failed');
      await this.db.job.update({
        where: { id: job.id },
        data: {
          status: exhausted ? 'FAILED' : 'QUEUED',
          lockedAt: null,
          lastError: message.slice(0, 1000),
          runAt: new Date(Date.now() + backoffMs),
        },
      });
    }
  }

  /** Re-queue jobs whose worker died mid-run. */
  async releaseStale(olderThanMs = 5 * 60_000): Promise<number> {
    const r = await this.db.job.updateMany({
      where: { status: 'RUNNING', lockedAt: { lt: new Date(Date.now() - olderThanMs) } },
      data: { status: 'QUEUED', lockedAt: null },
    });
    return r.count;
  }
}
