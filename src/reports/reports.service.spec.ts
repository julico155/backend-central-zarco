import { CompiledQuery } from 'kysely';
import { createRecordingDb, flatSql, TOTAL_AMOUNT_COLUMN } from '../../test/utils/recording-db';
import { SalesFilters } from './reports.range';
import { ReportsService } from './reports.service';

const filters: SalesFilters = { range: null, sessionId: 'session-1', sold: false };

/** Delivery en efectivo: Bs 22 de productos + Bs 17 de envío (del repartidor). */
const deliveryOrder = {
  id: 'order-1',
  order_number: 'ORD-0007',
  customer_name: 'Juan Pérez',
  channel: 'whatsapp',
  delivery_type: 'delivery',
  payment_method: 'cash',
  payment_status: 'paid',
  status: 'delivered',
  subtotal_amount: '22.00',
  delivery_base_amount: '15.00',
  delivery_surcharge_amount: '2.00',
  total_amount: '39.00',
  register_session_id: 'session-1',
  created_at: new Date('2026-10-20T23:00:00.000Z'),
};

function createService(respond: (q: CompiledQuery) => unknown[]) {
  const { db, queries } = createRecordingDb(respond);
  return { service: new ReportsService(db), queries };
}

/** Las queries de `orders` que agregan montos (las que llevan `sum(`). */
function amountSums(queries: CompiledQuery[]): string[] {
  return queries.map(flatSql).filter((s) => s.includes('sum('));
}

describe('ReportsService — las ventas cuentan solo productos, no el envío', () => {
  it('getKpis suma subtotal_amount', async () => {
    const { service, queries } = createService(() => [
      {
        channel: 'whatsapp',
        payment_method: 'cash',
        delivery_type: 'delivery',
        payment_status: 'paid',
        status: 'delivered',
        orders: '1',
        total: '22.00',
      },
    ]);

    const kpis = await service.getKpis(filters);

    const [sqlText] = amountSums(queries);
    expect(sqlText).toContain('coalesce(sum(orders.subtotal_amount), 0) as "total"');
    expect(sqlText).not.toMatch(TOTAL_AMOUNT_COLUMN);
    expect(kpis.sold).toEqual({ orders: 1, salesAmount: 22, averageTicket: 22 });
    expect(kpis.byDeliveryType).toEqual([{ key: 'delivery', orders: 1, salesAmount: 22 }]);
  });

  it('getTimeseries suma subtotal_amount', async () => {
    const { service, queries } = createService(() => [
      { bucket: '2026-10-20', orders: '1', total: '22.00' },
    ]);

    const series = await service.getTimeseries(filters, 'day');

    const [sqlText] = amountSums(queries);
    expect(sqlText).toContain('coalesce(sum(orders.subtotal_amount), 0) as "total"');
    expect(sqlText).not.toMatch(TOTAL_AMOUNT_COLUMN);
    expect(series.points).toEqual([{ bucket: '2026-10-20', orders: 1, salesAmount: 22 }]);
  });

  it('listOrders: totals.amount suma subtotal_amount y cada fila trae subtotalAmount y totalAmount', async () => {
    const { service, queries } = createService((q) => {
      const s = flatSql(q);
      if (s.includes('sum(')) return [{ orders: '1', total: '22.00' }];
      if (s.includes('from "orders"')) return [deliveryOrder];
      return [];
    });

    const result = await service.listOrders(filters, 50, 0);

    const [sqlText] = amountSums(queries);
    expect(sqlText).toContain('coalesce(sum(orders.subtotal_amount), 0) as "total"');
    expect(sqlText).not.toMatch(TOTAL_AMOUNT_COLUMN);
    expect(result.totals).toEqual({ orders: 1, amount: 22 });
    // totalAmount conserva su significado (comida + envío): no se tocó.
    expect(result.orders[0]).toMatchObject({ subtotalAmount: 22, totalAmount: 39 });
  });
});
