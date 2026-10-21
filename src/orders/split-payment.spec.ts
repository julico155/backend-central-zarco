import { createRecordingDb, flatSql, updatedValues } from '../../test/utils/recording-db';
import { OrdersService } from './orders.service';

const baseOrder = {
  id: 'order-1',
  order_number: 'ORD-0007',
  customer_id: null,
  channel: 'pos',
  customer_name: 'Juan Pérez',
  payment_method: 'cash',
  payment_status: 'unpaid',
  notes: null,
  status: 'confirmed',
  delivery_quote_status: null,
  delivery_distance_meters: null,
  cash_confirmed_at: null,
  split_cash_amount: null,
  split_qr_amount: null,
  split_cash_confirmed_at: null,
  status_updated_by: null,
  delivery_driver_name: null,
  delivery_accepted_at: null,
  delivered_at: null,
  created_at: new Date('2026-10-20T23:00:00.000Z'),
  updated_at: new Date('2026-10-20T23:00:00.000Z'),
};

/** Bs 22 de productos + Bs 17 de envío, cotizado. */
const deliveryOrder = {
  ...baseOrder,
  delivery_type: 'delivery',
  delivery_quote_status: 'quoted',
  subtotal_amount: '22.00',
  delivery_base_amount: '15.00',
  delivery_surcharge_amount: '2.00',
  total_amount: '39.00',
};

const pickupOrder = {
  ...baseOrder,
  delivery_type: 'pickup',
  subtotal_amount: '50.00',
  delivery_base_amount: '0.00',
  delivery_surcharge_amount: '0.00',
  total_amount: '50.00',
};

function createService(order: Record<string, unknown>) {
  const { db, queries } = createRecordingDb((q) => {
    const s = flatSql(q);
    if (s.startsWith('update "orders"')) return [{ ...order, ...updatedValues(q) }];
    if (s.includes('from "orders"')) return [order];
    return [];
  });
  const service = new OrdersService(
    db,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const updates = () => queries.filter((q) => flatSql(q).startsWith('update "orders"'));
  return { service, updates };
}

describe('OrdersService.setSplitPayment — las patas suman los productos, no el envío', () => {
  it('delivery: efectivo + QR que suman los productos (22) se acepta', async () => {
    const { service, updates } = createService(deliveryOrder);

    const result = await service.setSplitPayment('order-1', 10, 12);

    expect(updates()).toHaveLength(1);
    expect(updatedValues(updates()[0])).toMatchObject({
      payment_method: 'split',
      split_cash_amount: '10.00',
      split_qr_amount: '12.00',
    });
    expect(result).toMatchObject({
      paymentMethod: 'split',
      splitCashAmount: 10,
      splitQrAmount: 12,
      subtotalAmount: 22,
      totalAmount: 39,
    });
  });

  it('delivery: efectivo + QR que suman el total con envío (39) da 400 y explica por qué', async () => {
    const { service, updates } = createService(deliveryOrder);

    await expect(service.setSplitPayment('order-1', 20, 19)).rejects.toMatchObject({
      code: 'validation_error',
      message: expect.stringContaining('El envío no entra: lo cobra el repartidor.'),
    });
    expect(updates()).toHaveLength(0);
  });

  it('pickup: sin envío, subtotal = total y sigue igual que antes', async () => {
    const { service } = createService(pickupOrder);

    await expect(service.setSplitPayment('order-1', 20, 30)).resolves.toMatchObject({
      splitCashAmount: 20,
      splitQrAmount: 30,
    });
    await expect(service.setSplitPayment('order-1', 20, 20)).rejects.toMatchObject({
      code: 'validation_error',
      message: expect.not.stringContaining('envío'),
    });
  });
});
