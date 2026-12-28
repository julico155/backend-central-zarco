import { randomUUID } from 'node:crypto';
import { Kysely } from 'kysely';
import { Database } from '../src/database/types';
import { OrderReplacementService } from '../src/order-replacement/order-replacement.service';
import { createTestDb, describeIfDb } from './utils/test-db';

/** Cambio de QR a efectivo contra Postgres real (restricciones de pago incluidas). El banco está simulado. */
describeIfDb('OrderReplacementService.switchToCash (integración)', () => {
  let db: Kysely<Database>;
  let customerId: string;
  let seq = 0;
  const RUN = String(Date.now());
  const phone = `+5915${RUN.slice(-7)}`;

  beforeAll(async () => {
    db = createTestDb();
    const customer = await db.insertInto('customers').values({ phone, name: 'Efectivo e2e' }).returning('id').executeTakeFirstOrThrow();
    customerId = customer.id;
  });

  afterAll(async () => {
    const ids = (await db.selectFrom('orders').select('id').where('customer_id', '=', customerId).execute()).map((o) => o.id);
    await db.deleteFrom('bank_qr_charges').where('order_id', 'in', ids).execute();
    await db.deleteFrom('payment_attempts').where('order_id', 'in', ids).execute();
    await db.deleteFrom('orders').where('id', 'in', ids).execute();
    await db.deleteFrom('customers').where('id', '=', customerId).execute();
    await db.destroy();
  });

  function service(bankAnnuls: boolean) {
    const qrPayments = {
      resolveCharge: async () => undefined,
      retireForReplacedOrder: async (orderId: string) => {
        if (bankAnnuls) await db.updateTable('bank_qr_charges').set({ status: 'cancelled' }).where('order_id', '=', orderId).execute();
        return bankAnnuls;
      },
    };
    const orders = { sendQrConfirmationAfterQuote: async () => undefined };
    const settings = { getRow: async () => ({ cash_enabled: true }) };
    return new OrderReplacementService(db, {} as never, settings as never, {} as never, orders as never, qrPayments as never, {} as never);
  }

  async function seedQrOrder(): Promise<string> {
    seq += 1;
    const order = await db
      .insertInto('orders')
      .values({
        order_number: `CSH-${RUN}-${seq}`,
        bank_reference: randomUUID(),
        customer_id: customerId,
        channel: 'whatsapp',
        customer_name: 'Efectivo e2e',
        delivery_type: 'delivery',
        payment_method: 'qr',
        status: 'confirmed',
        subtotal_amount: '10.00',
        total_amount: '10.00',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const attempt = await db.insertInto('payment_attempts').values({ order_id: order.id, customer_id: customerId, opened_as: 'normal' }).returning('id').executeTakeFirstOrThrow();
    await db
      .insertInto('bank_qr_charges')
      .values({ order_id: order.id, payment_attempt_id: attempt.id, qr_id: `qr-${RUN}-${seq}`, transaction_id: randomUUID(), amount: '10.00', due_date: '2030-01-01', qr_image_base64: 'x', raw_generate_response: '{}' })
      .execute();
    return order.id;
  }

  const read = async (id: string) => ({
    order: await db.selectFrom('orders').select(['payment_method', 'payment_status', 'status']).where('id', '=', id).executeTakeFirstOrThrow(),
    attempt: await db.selectFrom('payment_attempts').select('review_status').where('order_id', '=', id).executeTakeFirstOrThrow(),
    charge: await db.selectFrom('bank_qr_charges').select('status').where('order_id', '=', id).executeTakeFirstOrThrow(),
  });

  it('deja el mismo pedido en efectivo, sin QR vivo ni intento abierto, y es repetible', async () => {
    const id = await seedQrOrder();
    await expect(service(true).switchToCash({ customerPhone: phone, orderId: id }, 'whatsapp')).resolves.toEqual({ result: 'switched' });
    await expect(service(true).switchToCash({ customerPhone: phone, orderId: id }, 'whatsapp')).resolves.toEqual({ result: 'switched' });
    await expect(read(id)).resolves.toEqual({
      order: { payment_method: 'cash', payment_status: 'unpaid', status: 'confirmed' },
      attempt: { review_status: 'rejected' },
      charge: { status: 'cancelled' },
    });
  });

  it('si el banco no anula, no cambia nada', async () => {
    const id = await seedQrOrder();
    await expect(service(false).switchToCash({ customerPhone: phone, orderId: id }, 'whatsapp')).resolves.toEqual({ result: 'qr_not_annulled' });
    await expect(read(id)).resolves.toEqual({
      order: { payment_method: 'qr', payment_status: 'unpaid', status: 'confirmed' },
      attempt: { review_status: 'pending_review' },
      charge: { status: 'pending' },
    });
  });
});
