import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Kysely } from 'kysely';
import { AppConfig } from '../src/config/configuration';
import { Database, OrderChannel, OrderPaymentMethod, OrderStatus } from '../src/database/types';
import { OrdersService } from '../src/orders/orders.service';
import { createTestDb, describeIfDb } from './utils/test-db';

/**
 * Qué cancela y qué NO cancela el cron de vencimiento, contra Postgres real:
 *   DATABASE_URL=... npm run migrate:up
 *   DATABASE_URL=... npm run test:e2e
 *
 * Dos regresiones a la vez: el efectivo confirmado nunca debe vencer (hubo 113
 * pedidos cancelados por error) y el efectivo que nunca recibió ubicación sí,
 * porque si no el cliente queda sin poder volver a pedir para siempre.
 */
describeIfDb('OrdersService.expireUnpaidOrders (integración)', () => {
  let db: Kysely<Database>;
  let orders: OrdersService;
  let customerId: string;
  let seq = 0;
  const RUN = String(Date.now());

  beforeAll(async () => {
    db = createTestDb();
    orders = new OrdersService(
      db,
      {} as never,
      {} as never,
      {} as never,
      { notifyNow: async () => undefined } as never,
      { resolveCharge: async () => undefined, cancelForOrder: async () => undefined } as never,
      {} as never,
      { get: () => 20 } as unknown as ConfigService<AppConfig, true>,
      {} as never,
    );
    const customer = await db
      .insertInto('customers')
      .values({ phone: `+5917${RUN.slice(-7)}`, name: 'Vencimiento e2e' })
      .returning('id')
      .executeTakeFirstOrThrow();
    customerId = customer.id;
  });

  afterAll(async () => {
    await db.deleteFrom('orders').where('customer_id', '=', customerId).execute();
    await db.deleteFrom('customers').where('id', '=', customerId).execute();
    await db.destroy();
  });

  async function seed(opts: {
    paymentMethod: OrderPaymentMethod;
    status: OrderStatus;
    channel?: OrderChannel;
    ageMinutes?: number;
    located?: boolean;
  }): Promise<string> {
    seq += 1;
    const row = await db
      .insertInto('orders')
      .values({
        order_number: `EXP-${RUN}-${seq}`,
        bank_reference: randomUUID(),
        customer_id: customerId,
        channel: opts.channel ?? 'whatsapp',
        customer_name: 'Vencimiento e2e',
        delivery_type: 'delivery',
        payment_method: opts.paymentMethod,
        status: opts.status,
        subtotal_amount: '10.00',
        total_amount: '10.00',
        ...(opts.located ? { delivery_latitude: -17.78, delivery_longitude: -63.18 } : {}),
        created_at: new Date(Date.now() - (opts.ageMinutes ?? 60) * 60_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function statusOf(id: string): Promise<OrderStatus> {
    const row = await db.selectFrom('orders').select('status').where('id', '=', id).executeTakeFirstOrThrow();
    return row.status;
  }

  it('cancela lo abandonado sin tocar el efectivo confirmado ni lo que espera a una persona', async () => {
    const cashNoLocation = await seed({ paymentMethod: 'cash', status: 'awaiting_location' });
    const cashWebNoLocation = await seed({ paymentMethod: 'cash', status: 'awaiting_location', channel: 'web' });
    const qrOld = await seed({ paymentMethod: 'qr', status: 'confirmed', located: true });
    const cashConfirmed = await seed({ paymentMethod: 'cash', status: 'confirmed', located: true });
    const cashWithLocation = await seed({ paymentMethod: 'cash', status: 'awaiting_location', located: true });
    const cashPos = await seed({ paymentMethod: 'cash', status: 'awaiting_location', channel: 'pos' });
    const cashRecent = await seed({ paymentMethod: 'cash', status: 'awaiting_location', ageMinutes: 5 });

    await orders.expireUnpaidOrders(20);

    await expect(statusOf(cashNoLocation)).resolves.toBe('cancelled');
    await expect(statusOf(cashWebNoLocation)).resolves.toBe('cancelled');
    await expect(statusOf(qrOld)).resolves.toBe('cancelled');
    await expect(statusOf(cashConfirmed)).resolves.toBe('confirmed');
    await expect(statusOf(cashWithLocation)).resolves.toBe('awaiting_location');
    await expect(statusOf(cashPos)).resolves.toBe('awaiting_location');
    await expect(statusOf(cashRecent)).resolves.toBe('awaiting_location');
  });
});
