import { Kysely } from 'kysely';
import { Database } from '../src/database/types';
import { DeliveryService } from '../src/delivery/delivery.service';
import { PlatformQuoteService } from '../src/delivery/platform-quote.service';
import { SmarkyClient } from '../src/delivery/smarky/smarky-client';
import { createTestDb, describeIfDb } from './utils/test-db';

/**
 * Cotización con el reparto por plataforma contra Postgres real: lo que queda guardado en el
 * pedido y en `delivery_quote_requests` sale de la plataforma, aunque el POS tenga la lluvia
 * encendida. El cliente HTTP es el real; solo la red va simulada.
 */
describeIfDb('Cotización de envío desde la plataforma de reparto (integración)', () => {
  const RUN = String(Date.now());
  const key = (suffix: string) => `e2e-plat-${RUN}-${suffix}`;
  const A = { latitude: -17.78, longitude: -63.18 };

  let platformReply: () => Promise<Response>;
  const reply = (status: number, body: unknown) => async () =>
    new Response(JSON.stringify(body), { status });
  const quoted = (base: string, rain: string, meters = 2300) =>
    reply(201, {
      quoteId: 'q',
      distanceMeters: meters,
      bandIndex: 3,
      baseFee: base,
      rainSurcharge: rain,
      fee: (Number(base) + Number(rain)).toFixed(2),
      estimatedMinutes: 8,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });

  const mustNotBeUsed = () => {
    throw new Error('con la plataforma no se usa el tarifario ni la distancia del POS');
  };

  let db: Kysely<Database>;
  let delivery: DeliveryService;
  const customerIds: string[] = [];
  let seq = 0;

  async function newOrder() {
    const n = ++seq;
    const customer = await db
      .insertInto('customers')
      .values({ phone: `+59198${RUN.slice(-6)}${String(n).padStart(2, '0')}`, name: 'e2e-plat', email: null })
      .returning('id')
      .executeTakeFirstOrThrow();
    customerIds.push(customer.id);
    const order = await db
      .insertInto('orders')
      .values({
        order_number: `ORD-PLAT-${RUN}-${n}`,
        customer_id: customer.id,
        channel: 'whatsapp',
        customer_name: 'e2e-plat',
        delivery_type: 'delivery',
        payment_method: 'qr',
        status: 'awaiting_location',
        subtotal_amount: '50.00',
        total_amount: '50.00',
        delivery_pricing: 'dynamic',
        delivery_quote_status: 'pending',
        delivery_latitude: A.latitude,
        delivery_longitude: A.longitude,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return order.id;
  }

  const readOrder = (id: string) =>
    db
      .selectFrom('orders')
      .select([
        'status',
        'delivery_quote_status',
        'delivery_distance_meters',
        'delivery_base_amount',
        'delivery_surcharge_amount',
        'total_amount',
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  beforeAll(() => {
    db = createTestDb();
    const client = new SmarkyClient({
      baseUrl: 'https://plataforma.test',
      apiKey: 'k',
      fetchFn: (() => platformReply()) as typeof fetch,
      sleep: async () => undefined,
    });
    const posRainOn = { getRow: async () => ({ rain_surcharge_enabled: true, rain_surcharge_amount: '5.00' }) };
    delivery = new DeliveryService(
      db,
      { feeForMeters: mustNotBeUsed, maxAutomaticMeters: mustNotBeUsed } as never,
      { metersBetween: mustNotBeUsed } as never,
      posRainOn as never,
      new PlatformQuoteService(client),
    );
  });

  afterAll(async () => {
    if (customerIds.length > 0) {
      await db.deleteFrom('orders').where('customer_id', 'in', customerIds).execute();
      await db.deleteFrom('customers').where('id', 'in', customerIds).execute();
    }
    await db.deleteFrom('delivery_quote_requests').where('idempotency_key', 'like', `e2e-plat-${RUN}%`).execute();
    await db.destroy();
  });

  it('sin pedido: guarda tarifa y lluvia de la plataforma', async () => {
    platformReply = quoted('14.00', '4.00');
    await expect(delivery.quoteStandalone({ ...A }, key('lluvia'))).resolves.toMatchObject({
      status: 'quoted',
      distanceMeters: 2300,
      feeAmount: 14,
      surchargeAmount: 4,
      totalAmount: 18,
    });
  });

  it('sin pedido fuera de cobertura: manual_quote con la distancia de la plataforma', async () => {
    platformReply = reply(422, {
      code: 'out_of_coverage',
      message: 'fuera',
      details: { distanceMeters: 25100, maxDistanceMeters: 20999 },
    });
    await expect(delivery.quoteStandalone({ ...A }, key('fuera'))).resolves.toMatchObject({
      status: 'manual_quote',
      distanceMeters: 25100,
      totalAmount: null,
      errorCode: 'out_of_coverage',
    });
  });

  it('pedido con lluvia en la plataforma: congela su tarifa y su recargo, no los 5 Bs del POS', async () => {
    const id = await newOrder();
    platformReply = quoted('14.00', '4.00');
    await expect(delivery.quoteForOrder(id)).resolves.toMatchObject({ result: 'applied', totalAmount: 68 });

    // Apagar la lluvia después no cambia lo ya cotizado.
    platformReply = quoted('14.00', '0.00');
    await expect(delivery.quoteForOrder(id)).resolves.toMatchObject({ result: 'already_applied', totalAmount: 68 });
    expect(await readOrder(id)).toMatchObject({
      status: 'confirmed',
      delivery_quote_status: 'quoted',
      delivery_distance_meters: 2300,
      delivery_base_amount: '14.00',
      delivery_surcharge_amount: '4.00',
      total_amount: '68.00',
    });
  });

  it('pedido sin lluvia en la plataforma: sin recargo aunque el POS la tenga encendida', async () => {
    const id = await newOrder();
    platformReply = quoted('10.00', '0.00', 900);
    await delivery.quoteForOrder(id);
    expect(await readOrder(id)).toMatchObject({ delivery_surcharge_amount: '0.00', total_amount: '60.00' });
  });

  it('fuera de cobertura: pending_manual, y el monto manual es el envío completo', async () => {
    const id = await newOrder();
    platformReply = reply(422, { code: 'out_of_coverage', message: 'fuera', details: { distanceMeters: 25100 } });
    await expect(delivery.quoteForOrder(id)).resolves.toMatchObject({ result: 'pending_manual' });
    await expect(delivery.setManualQuote(id, 60)).resolves.toMatchObject({
      result: 'applied',
      deliverySurchargeAmount: 0,
      totalAmount: 110,
    });
  });

  it('plataforma caída: error y el pedido queda intacto para reintentar', async () => {
    const id = await newOrder();
    platformReply = reply(503, { code: 'routing_unavailable', message: 'x' });
    await expect(delivery.quoteForOrder(id)).rejects.toMatchObject({ code: 'delivery_platform_unavailable' });
    expect(await readOrder(id)).toMatchObject({
      status: 'awaiting_location',
      delivery_quote_status: 'pending',
      delivery_base_amount: '0.00',
      delivery_surcharge_amount: '0.00',
      total_amount: '50.00',
    });
  });
});
