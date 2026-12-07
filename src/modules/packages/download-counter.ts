/**
 * Async download accounting (§6.1 downloads_daily "异步落账", §7.3 step for
 * tarball GET): each tarball GET enqueues an UPSERT into downloads_daily
 * (UTC day) plus a downloads_total increment on packages, without blocking
 * the response. The counter tracks the pending promises so tests can flush
 * them deterministically (RG-2-2 条件请求与计数有用例).
 */
import { sql } from 'kysely';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { DB } from '../../db';
import { asRegistryDb, utcDay, type RegistryDb } from './db-views';

@Injectable()
export class DownloadCounter {
  private readonly logger = new Logger(DownloadCounter.name);
  private readonly pending = new Set<Promise<void>>();

  constructor(@Inject(DB) private readonly db: Kysely<unknown>) {}

  /** Fire-and-forget count for one tarball download. */
  countDownload(packageId: string): void {
    const task = this.record(packageId)
      .catch((error: unknown) => {
        this.logger.warn(
          `download accounting failed for ${packageId}: ${(error as Error).message}`,
        );
      })
      .finally(() => {
        this.pending.delete(task);
      });
    this.pending.add(task);
  }

  /** Test/observability hook: wait until every enqueued write settled. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async record(packageId: string): Promise<void> {
    const db: RegistryDb = asRegistryDb(this.db);
    const day = utcDay();
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('downloads_daily')
        .values({ package_id: packageId, day, count: 1 })
        .onConflict((oc) =>
          oc.columns(['package_id', 'day']).doUpdateSet({ count: sql`downloads_daily.count + 1` }),
        )
        .execute();
      await trx
        .updateTable('packages')
        .set({ downloads_total: sql`downloads_total + 1` })
        .where('id', '=', packageId)
        .execute();
    });
  }
}
