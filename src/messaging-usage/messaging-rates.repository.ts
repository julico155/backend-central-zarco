import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { KYSELY } from '../database/database.module';
import { Database } from '../database/types';

export interface MessagingRate {
  rateUsd: number;
  usdToBob: number | null;
}

@Injectable()
export class MessagingRatesRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<Database>) {}

  /** El precio vigente en `month`: el último fijado que no sea posterior. */
  async findFor(month: string): Promise<MessagingRate | null> {
    const row = await this.db
      .selectFrom('messaging_rates')
      .select(['rate_usd', 'usd_to_bob'])
      .where('effective_month', '<=', month)
      .orderBy('effective_month', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;
    return { rateUsd: Number(row.rate_usd), usdToBob: row.usd_to_bob === null ? null : Number(row.usd_to_bob) };
  }

  async save(month: string, rate: MessagingRate, updatedBy: string): Promise<void> {
    const values = {
      rate_usd: rate.rateUsd,
      usd_to_bob: rate.usdToBob,
      updated_by: updatedBy,
      updated_at: new Date(),
    };
    await this.db
      .insertInto('messaging_rates')
      .values({ effective_month: month, ...values })
      .onConflict((oc) => oc.column('effective_month').doUpdateSet(values))
      .execute();
  }
}
