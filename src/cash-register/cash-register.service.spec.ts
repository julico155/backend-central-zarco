import { CompiledQuery } from 'kysely';
import {
  createRecordingDb,
  flatSql,
  TOTAL_AMOUNT_COLUMN,
  updatedValues,
} from '../../test/utils/recording-db';
import { CashRegisterService } from './cash-register.service';

const openSession = {
  id: 'session-1',
  status: 'open',
  opened_at: new Date('2026-10-20T22:00:00.000Z'),
  opened_by: 'cajero1',
  opening_amount: '100.00',
  closed_at: null,
  closed_by: null,
  counted_cash_amount: null,
  expected_cash_amount: null,
  cash_difference: null,
  total_cash_sales_amount: null,
  total_qr_sales_amount: null,
  total_sales_amount: null,
  notes: null,
};

const isSalesSum = (q: CompiledQuery) => flatSql(q).includes('as "cash_total"');

/**
 * Caso del pedido real: delivery de Bs 22 en productos + Bs 17 de envío.
 * La base contesta lo que sumaría `subtotal_amount` (22 en efectivo, 30 por
 * QR); lo que se prueba es que la query sume esa columna y no `total_amount`.
 */
function createService() {
  const { db, queries } = createRecordingDb((q) => {
    if (isSalesSum(q)) return [{ cash_total: '22.00', qr_total: '30.00' }];
    if (flatSql(q).startsWith('update "cash_register_sessions"')) {
      return [
        {
          ...openSession,
          status: 'closed',
          closed_at: new Date('2026-10-21T06:00:00.000Z'),
          closed_by: 'cajero1',
          counted_cash_amount: '122.00',
          expected_cash_amount: '122.00',
          cash_difference: '0.00',
          total_cash_sales_amount: '22.00',
          total_qr_sales_amount: '30.00',
          total_sales_amount: '52.00',
        },
      ];
    }
    if (flatSql(q).includes('from "cash_register_sessions"')) return [openSession];
    return [];
  });
  return { service: new CashRegisterService(db), queries };
}

function salesSumQuery(queries: CompiledQuery[]): CompiledQuery {
  const query = queries.find(isSalesSum);
  if (!query) throw new Error('No se ejecutó la suma de ventas de la caja.');
  return query;
}

describe('CashRegisterService — la caja cuenta solo productos, no el envío', () => {
  it('suma subtotal_amount para cash y qr, y las patas declaradas del split', async () => {
    const { service, queries } = createService();

    await service.getCurrent();

    const sqlText = flatSql(salesSumQuery(queries));
    expect(sqlText).toContain("when payment_method = 'cash' then subtotal_amount");
    expect(sqlText).toContain("when payment_method = 'split' then split_cash_amount");
    expect(sqlText).toContain("when payment_method = 'qr' then subtotal_amount");
    expect(sqlText).toContain("when payment_method = 'split' then split_qr_amount");
    expect(sqlText).not.toMatch(TOTAL_AMOUNT_COLUMN);
  });

  it('sigue sumando solo lo ya pagado de esta caja', async () => {
    const { service, queries } = createService();

    await service.getCurrent();

    const query = salesSumQuery(queries);
    expect(flatSql(query)).toContain('where "register_session_id" = $1 and "payment_status" = $2');
    expect(query.parameters).toEqual(['session-1', 'paid']);
  });

  it('liveTotals: el efectivo esperado es apertura + productos en efectivo (22), no 39 con envío', async () => {
    const { service } = createService();

    const current = await service.getCurrent();

    expect(current?.liveTotals).toEqual({
      totalCashSalesAmount: 22,
      totalQrSalesAmount: 30,
      totalSalesAmount: 52,
      expectedCashAmount: 122,
    });
  });

  it('close congela los mismos montos de productos en la fila de la caja', async () => {
    const { service, queries } = createService();

    const closed = await service.close(122, undefined, 'cajero1');

    expect(flatSql(salesSumQuery(queries))).not.toMatch(TOTAL_AMOUNT_COLUMN);
    const update = queries.find((q) => flatSql(q).startsWith('update "cash_register_sessions"'));
    expect(update && updatedValues(update)).toMatchObject({
      counted_cash_amount: '122.00',
      expected_cash_amount: '122.00',
      cash_difference: '0.00',
      total_cash_sales_amount: '22.00',
      total_qr_sales_amount: '30.00',
      total_sales_amount: '52.00',
    });
    expect(closed).toMatchObject({
      expectedCashAmount: 122,
      cashDifference: 0,
      totalCashSalesAmount: 22,
      totalQrSalesAmount: 30,
      totalSalesAmount: 52,
    });
  });
});
