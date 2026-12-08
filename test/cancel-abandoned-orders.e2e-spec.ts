import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Kysely } from 'kysely';
import { AppConfig } from '../src/config/configuration';
import { Database, OrderChannel, OrderPaymentMethod, OrderStatus } from '../src/database/types';
import { OrdersService } from '../src/orders/orders.service';
import { createTestDb, describeIfDb } from './utils/test-db';

/**
 * Limpieza de fin de jornada de lo que nunca se terminó de armar, contra Postgres real. El caso que motivó esto: un
 * pedido en efectivo con ubicación pero sin cotización de envío quedaba vivo para siempre y bloqueaba al cliente.
 */
describeIfDb('OrdersService.cancelAbandonedOrders (integración)', () => {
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
      {} as never,
      { resolveCharge: async () => undefined, cancelForOrder: async () => undefined } as never,
      { get: () => 20 } as unknown as ConfigService<AppConfig, true>,
      {} as never,
    );
    const customer = await db
      .insertInto('customers')
      .values({ phone: `+5916${RUN.slice(-7)}`, name: 'Abandonados e2e' })
      .returning('id')
      .executeTakeFirstOrThrow();
    customerId = customer.id;
  });

  afterAll(async () => {
    await db.deleteFrom('orders').where('customer_id', '=', customerId).execute();
    await db.deleteFrom('customers').where('id', '=', customerId).execute();
    await db.destroy();
  });

  async function seed(opts: { paymentMethod: OrderPaymentMethod; status: OrderStatus; channel?: OrderChannel; ageHours?: number; paymentStatus?: 'unpaid' | 'paid' | 'rejected' }): Promise<string> {
    seq += 1;
    const row = await db
      .insertInto('orders')
      .values({
        order_number: `ABN-${RUN}-${seq}`,
        bank_reference: randomUUID(),
        customer_id: customerId,
        channel: opts.channel ?? 'whatsapp',
        customer_name: 'Abandonados e2e',
        delivery_type: 'delivery',
        payment_method: opts.paymentMethod,
        payment_status: opts.paymentStatus ?? 'unpaid',
        status: opts.status,
        subtotal_amount: '10.00',
        total_amount: '10.00',
        delivery_latitude: -17.78,
        delivery_longitude: -63.18,
        created_at: new Date(Date.now() - (opts.ageHours ?? 30) * 3_600_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function statusOf(id: string): Promise<OrderStatus> {
    const row = await db.selectFrom('orders').select('status').where('id', '=', id).executeTakeFirstOrThrow();
    return row.status;
  }

  it('cancela lo sin terminar de jornadas anteriores y no toca lo demás', async () => {
    const cashPendingQuote = await seed({ paymentMethod: 'cash', status: 'awaiting_location' });
    const webPendingQuote = await seed({ paymentMethod: 'cash', status: 'awaiting_location', channel: 'web' });
    const rejected = await seed({ paymentMethod: 'qr', status: 'awaiting_location', paymentStatus: 'rejected' });
    const paid = await seed({ paymentMethod: 'qr', status: 'awaiting_location', paymentStatus: 'paid' });
    const confirmed = await seed({ paymentMethod: 'cash', status: 'confirmed' });
    const pos = await seed({ paymentMethod: 'cash', status: 'awaiting_location', channel: 'pos' });
    const tonight = await seed({ paymentMethod: 'cash', status: 'awaiting_location', ageHours: 1 });

    await orders.cancelAbandonedOrders(new Date(Date.now() - 12 * 3_600_000));

    await expect(statusOf(cashPendingQuote)).resolves.toBe('cancelled');
    await expect(statusOf(webPendingQuote)).resolves.toBe('cancelled');
    await expect(statusOf(rejected)).resolves.toBe('cancelled');
    await expect(statusOf(paid)).resolves.toBe('awaiting_location');
    await expect(statusOf(confirmed)).resolves.toBe('confirmed');
    await expect(statusOf(pos)).resolves.toBe('awaiting_location');
    await expect(statusOf(tonight)).resolves.toBe('awaiting_location');
  });
});
