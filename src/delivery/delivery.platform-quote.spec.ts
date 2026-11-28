import { DeliveryService } from './delivery.service';
import { PlatformQuoteService } from './platform-quote.service';
import { SmarkyApiError, SmarkyClient } from './smarky/smarky-client';

/**
 * Cotización que ve el cliente (agente por ubicación y menú web: `POST /delivery/quotes`).
 * Con el reparto por plataforma tiene que ser la de la plataforma —tarifa y recargo por
 * lluvia—, que es lo que ve y cobra la moto. Las bandas y la lluvia del POS no pueden colarse.
 */
describe('DeliveryService.quoteStandalone y el origen del precio', () => {
  // Doble mínimo de Kysely para delivery_quote_requests: lo que se inserta es lo que se devuelve.
  function fakeDb() {
    const rows: Record<string, unknown>[] = [];
    const byKey = (key: unknown) => rows.find((r) => r.idempotency_key === key);
    return {
      rows,
      selectFrom: () => ({
        selectAll: () => ({
          where: (_col: string, _op: string, key: unknown) => ({
            executeTakeFirst: async () => byKey(key),
            executeTakeFirstOrThrow: async () => byKey(key),
          }),
        }),
      }),
      insertInto: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflict: () => ({
            returningAll: () => ({
              executeTakeFirst: async () => {
                const row = { id: `quote-${rows.length + 1}`, ...values };
                rows.push(row);
                return row;
              },
            }),
          }),
        }),
      }),
    };
  }

  // El POS tiene la lluvia ENCENDIDA con 5 Bs: con la plataforma no debe sumarse nunca.
  const settings = {
    restaurant_latitude: -17.7833,
    restaurant_longitude: -63.1821,
    rain_surcharge_enabled: true,
    rain_surcharge_amount: '5.00',
  };

  const platformQuote = (rainSurcharge: string) => ({
    quoteId: 'q-1',
    distanceMeters: 2300,
    baseFee: '14.00',
    rainSurcharge,
    fee: (14 + Number(rainSurcharge)).toFixed(2),
    estimatedMinutes: 8,
    expiresAt: new Date().toISOString(),
  });

  function build(quoteForCustomer: jest.Mock | null) {
    const db = fakeDb();
    const tariff = { feeForMeters: jest.fn(async () => ({ ok: true as const, amount: 7, bandIndex: 1 })) };
    const distance = { metersBetween: jest.fn(async () => ({ meters: 1800, source: 'mapbox' as const })) };
    const operationalSettings = { getRow: jest.fn(async () => settings) };
    const client = quoteForCustomer ? ({ quoteForCustomer } as unknown as SmarkyClient) : null;
    const service = new DeliveryService(
      db as never,
      tariff as never,
      distance as never,
      operationalSettings as never,
      new PlatformQuoteService(client),
    );
    return { service, db, tariff, distance };
  }

  const dto = { latitude: -17.7806, longitude: -63.1821 };

  it('con lluvia en la plataforma: su tarifa y su recargo, sin tocar las bandas del POS', async () => {
    const quote = jest.fn(async () => platformQuote('4.00'));
    const { service, tariff, distance } = build(quote);

    await expect(service.quoteStandalone(dto, 'k-1')).resolves.toEqual({
      id: 'quote-1',
      status: 'quoted',
      distanceMeters: 2300,
      feeAmount: 14,
      surchargeAmount: 4,
      totalAmount: 18,
      errorCode: null,
    });
    expect(quote).toHaveBeenCalledWith({ latitude: dto.latitude, longitude: dto.longitude });
    expect(tariff.feeForMeters).not.toHaveBeenCalled();
    expect(distance.metersBetween).not.toHaveBeenCalled();
  });

  it('sin lluvia en la plataforma no hay recargo aunque el POS lo tenga encendido', async () => {
    const { service } = build(jest.fn(async () => platformQuote('0.00')));
    await expect(service.quoteStandalone(dto, 'k-2')).resolves.toMatchObject({
      surchargeAmount: 0,
      totalAmount: 14,
    });
  });

  it('el reintento con la misma Idempotency-Key devuelve lo mismo sin volver a cotizar', async () => {
    const quote = jest.fn(async () => platformQuote('0.00'));
    const { service } = build(quote);
    const first = await service.quoteStandalone(dto, 'k-3');
    await expect(service.quoteStandalone(dto, 'k-3')).resolves.toEqual(first);
    expect(quote).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['out_of_coverage', { distanceMeters: 25100 }, 25100],
    ['no_route', null, null],
  ])('%s: cotización manual, nunca un precio', async (code, details, meters) => {
    const quote = jest.fn(async () => {
      throw new SmarkyApiError(422, code, 'sin cobertura', details);
    });
    const { service, tariff } = build(quote);
    await expect(service.quoteStandalone(dto, 'k-4')).resolves.toMatchObject({
      status: 'manual_quote',
      distanceMeters: meters,
      totalAmount: null,
      errorCode: code,
    });
    expect(tariff.feeForMeters).not.toHaveBeenCalled();
  });

  it.each([
    ['la plataforma no responde', async () => Promise.reject(new SmarkyApiError(0, 'network_error', 'x'))],
    ['responde sin los montos', async () => ({ quoteId: 'q', distanceMeters: 1, fee: '10.00' })],
  ])('si %s: error y no se guarda nada ni se usa el POS', async (_caso, respuesta) => {
    const { service, db, tariff } = build(jest.fn(respuesta));
    await expect(service.quoteStandalone(dto, 'k-5')).rejects.toMatchObject({
      code: 'delivery_platform_unavailable',
    });
    expect(tariff.feeForMeters).not.toHaveBeenCalled();
    expect(db.rows).toHaveLength(0);
  });

  it('sin plataforma (reparto interno) sigue como antes: bandas y lluvia del POS', async () => {
    const { service, tariff } = build(null);
    await expect(service.quoteStandalone(dto, 'k-6')).resolves.toMatchObject({
      status: 'quoted',
      distanceMeters: 1800,
      feeAmount: 7,
      surchargeAmount: 5,
      totalAmount: 12,
    });
    expect(tariff.feeForMeters).toHaveBeenCalled();
  });
});
