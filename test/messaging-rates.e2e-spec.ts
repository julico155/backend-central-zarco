import { Kysely } from 'kysely';
import { Database } from '../src/database/types';
import { MessagingRatesRepository } from '../src/messaging-usage/messaging-rates.repository';
import { createTestDb, describeIfDb } from './utils/test-db';

/**
 * El precio por mensaje contra Postgres real:
 *   DATABASE_URL=... npm run migrate:up
 *   DATABASE_URL=... npm run test:e2e
 */
describeIfDb('MessagingRatesRepository (integración)', () => {
  let db: Kysely<Database>;
  let rates: MessagingRatesRepository;
  // Años lejanos para no pisar precios reales de la base donde se corra.
  const months = ['2090-03', '2090-06'];

  beforeAll(() => {
    db = createTestDb();
    rates = new MessagingRatesRepository(db);
  });

  afterAll(async () => {
    await db.deleteFrom('messaging_rates').where('effective_month', 'in', months).execute();
    await db.destroy();
  });

  it('cada mes usa el último precio fijado hasta entonces, y guardar de nuevo lo reemplaza', async () => {
    await rates.save('2090-03', { rateUsd: 0.0105, usdToBob: null }, 'e2e');
    await rates.save('2090-06', { rateUsd: 0.02, usdToBob: 10 }, 'e2e');
    await rates.save('2090-06', { rateUsd: 0.0113, usdToBob: 12.5 }, 'e2e');

    await expect(rates.findFor('2090-05')).resolves.toEqual({ rateUsd: 0.0105, usdToBob: null });
    await expect(rates.findFor('2090-06')).resolves.toEqual({ rateUsd: 0.0113, usdToBob: 12.5 });
    await expect(rates.findFor('2091-01')).resolves.toEqual({ rateUsd: 0.0113, usdToBob: 12.5 });
  });
});
