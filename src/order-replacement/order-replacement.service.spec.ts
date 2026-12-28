import { OrderReplacementService } from './order-replacement.service';

/** Query builder falso: cualquier método de encadenado se devuelve a sí mismo; los terminales resuelven `result`. */
function chain(result: unknown) {
  const obj: Record<string, jest.Mock> = {};
  for (const method of ['select', 'selectAll', 'where', 'orderBy', 'limit', 'forUpdate', 'set', 'innerJoin']) {
    obj[method] = jest.fn(() => obj);
  }
  obj.execute = jest.fn().mockResolvedValue(Array.isArray(result) ? result : []);
  obj.executeTakeFirst = jest.fn().mockResolvedValue(result);
  obj.executeTakeFirstOrThrow = jest.fn().mockResolvedValue(result);
  return obj;
}

function tableRouter(byTable: Record<string, ReturnType<typeof chain>>) {
  return jest.fn((table: string) => byTable[table] ?? chain(undefined));
}

const customer = { id: 'customer-1' };

function createService(opts: {
  dbSelectFrom: jest.Mock;
  trxSelectFrom?: jest.Mock;
  trxUpdateTable?: jest.Mock;
  qrPayments?: Partial<{ resolveCharge: jest.Mock; retireForReplacedOrder: jest.Mock }>;
  settings?: Record<string, unknown>;
  orders?: Partial<{
    createOrderInTransaction: jest.Mock;
    applyLocationLocked: jest.Mock;
    findById: jest.Mock;
    notifyOrderCreated: jest.Mock;
    sendQrConfirmationAfterQuote: jest.Mock;
  }>;
}) {
  const trx = { selectFrom: opts.trxSelectFrom ?? jest.fn(), updateTable: opts.trxUpdateTable ?? jest.fn(() => chain(undefined)) };
  const db = { selectFrom: opts.dbSelectFrom, transaction: () => ({ execute: async (fn: (t: typeof trx) => unknown) => fn(trx) }) };
  const idempotency = {
    run: jest.fn(async ({ execute }: { execute: (t: typeof trx) => Promise<{ status: number; body: unknown }> }) => {
      const result = await execute(trx);
      return { body: result.body, status: result.status, created: true };
    }),
  };
  const operationalSettings = {
    getRow: jest.fn().mockResolvedValue({ business_opens_hour: 0, business_closes_hour: 23, ...opts.settings }),
  };
  const cashRegister = { isOpen: jest.fn().mockResolvedValue(true) };
  const orders = {
    sendQrConfirmationAfterQuote: jest.fn().mockResolvedValue(undefined),
    createOrderInTransaction: jest.fn().mockResolvedValue({ id: 'new-order', orderNumber: 'ORD-NEW' }),
    applyLocationLocked: jest.fn().mockResolvedValue({ decision: 'attach', quote: { result: 'applied' } }),
    findById: jest.fn().mockResolvedValue({ id: 'new-order' }),
    notifyOrderCreated: jest.fn().mockResolvedValue(undefined),
    ...opts.orders,
  };

  const qrPayments = {
    resolveCharge: jest.fn().mockResolvedValue(undefined),
    retireForReplacedOrder: jest.fn().mockResolvedValue(true),
    ...opts.qrPayments,
  };

  const deliveryNotices = { notifyReplaced: jest.fn().mockResolvedValue(undefined) };

  const service = new OrderReplacementService(
    db as never,
    idempotency as never,
    operationalSettings as never,
    cashRegister as never,
    orders as never,
    qrPayments as never,
    deliveryNotices as never,
  );
  return { service, trx, orders, qrPayments, deliveryNotices };
}

describe('OrderReplacementService.resolveReplaceable', () => {
  it('returns no_order when the phone has no customer', async () => {
    const { service } = createService({ dbSelectFrom: tableRouter({ customers: chain(undefined) }) });
    await expect(service.resolveReplaceable('+59170001234', 'whatsapp')).resolves.toEqual({ result: 'no_order' });
  });

  it('returns no_order when the customer has no active order', async () => {
    const { service } = createService({
      dbSelectFrom: tableRouter({ customers: chain(customer), orders: chain(undefined) }),
    });
    await expect(service.resolveReplaceable('+59170001234', 'whatsapp')).resolves.toEqual({ result: 'no_order' });
  });

  it('returns not_replaceable when the active order is already paid', async () => {
    const order = { id: 'order-1', order_number: 'ORD-0001', status: 'confirmed', payment_status: 'paid', delivery_type: 'pickup', delivery_latitude: null, delivery_longitude: null, notes: null };
    const ordersChain = chain(order);
    const { service } = createService({
      dbSelectFrom: tableRouter({
        customers: chain(customer),
        orders: ordersChain,
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });
    await expect(service.resolveReplaceable('+59170001234', 'whatsapp')).resolves.toEqual({
      result: 'not_replaceable',
      reasonCode: 'already_paid',
    });
    // El "último pedido activo" nunca cruza de canal — un pedido POS del mismo cliente no es candidato.
    expect(ordersChain.where).toHaveBeenCalledWith('channel', '=', 'whatsapp');
  });

  it('returns the cart (ids + quantities, no prices) for a replaceable order', async () => {
    const order = { id: 'order-1', order_number: 'ORD-0001', status: 'awaiting_location', payment_status: 'unpaid', payment_method: 'qr', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null, notes: null };
    const items = [{ product_id: 'p1', quantity: 2, excluded_complements: ['quirquiña'] }];
    const promotions = [{ promotion_id: 'promo-1', combo_quantity: 1 }];
    const { service } = createService({
      dbSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(order),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
        order_items: chain(items),
        order_promotions: chain(promotions),
      }),
    });

    await expect(service.resolveReplaceable('+59170001234', 'whatsapp')).resolves.toEqual({
      result: 'replaceable',
      orderId: 'order-1',
      orderNumber: 'ORD-0001',
      status: 'awaiting_location',
      deliveryType: 'delivery',
      paymentMethod: 'qr',
      hasLocation: false,
      cart: {
        deliveryType: 'delivery',
        items: [{ productId: 'p1', quantity: 2, excludedComplements: ['quirquiña'] }],
        promotions: [{ promotionId: 'promo-1', quantity: 1 }],
      },
    });
  });
});

describe('OrderReplacementService.appendNote', () => {
  const dto = { customerPhone: '+59170001234', note: 'sin cebolla', sourceMessageId: 'wamid-1' };

  it('returns no_order when the phone has no customer', async () => {
    const { service } = createService({ dbSelectFrom: jest.fn(), trxSelectFrom: tableRouter({ customers: chain(undefined) }) });
    await expect(service.appendNote(dto, 'whatsapp-gateway', 'whatsapp')).resolves.toEqual({ result: 'no_order' });
  });

  it('returns not_allowed when the active order already has a money signal', async () => {
    const order = { id: 'order-1', status: 'confirmed', payment_status: 'unpaid', notes: null };
    const ordersChain = chain(order);
    const { service, trx } = createService({
      dbSelectFrom: jest.fn(),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: ordersChain,
        bank_qr_charges: chain([{ status: 'paid_unapplied', paid_detected_at: new Date() }]),
        payment_attempts: chain([]),
      }),
    });
    await expect(service.appendNote(dto, 'whatsapp-gateway', 'whatsapp')).resolves.toEqual({
      result: 'not_allowed',
      reasonCode: 'payment_in_progress',
    });
    expect(trx.updateTable).not.toHaveBeenCalled();
    expect(ordersChain.where).toHaveBeenCalledWith('channel', '=', 'whatsapp');
  });

  it('never resolves/writes over a POS order even if it is the customer’s most recent (channel filter in the query itself)', async () => {
    // El mock no simula filtrado real; esto verifica que la query arma el
    // WHERE channel='whatsapp' — la garantía real la da Postgres al filtrar.
    const ordersChain = chain(undefined); // "ninguna fila pasa el filtro" (todo lo del cliente es POS)
    const { service } = createService({
      dbSelectFrom: jest.fn(),
      trxSelectFrom: tableRouter({ customers: chain(customer), orders: ordersChain }),
    });
    await expect(service.appendNote(dto, 'whatsapp-gateway', 'whatsapp')).resolves.toEqual({ result: 'no_order' });
    expect(ordersChain.where).toHaveBeenCalledWith('channel', '=', 'whatsapp');
  });

  it('appends to existing notes and saves', async () => {
    const order = { id: 'order-1', status: 'confirmed', payment_status: 'unpaid', notes: 'ya tenía una nota' };
    const updateOrders = chain(undefined);
    const { service, trx } = createService({
      dbSelectFrom: jest.fn(),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(order),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
      trxUpdateTable: jest.fn(() => updateOrders),
    });

    await expect(service.appendNote(dto, 'whatsapp-gateway', 'whatsapp')).resolves.toEqual({ result: 'saved' });
    expect(trx.updateTable).toHaveBeenCalledWith('orders');
    expect(updateOrders.set).toHaveBeenCalledWith(
      expect.objectContaining({ notes: 'ya tenía una nota\nsin cebolla' }),
    );
  });
});

describe('OrderReplacementService.createReplacement', () => {
  const dto = {
    customerPhone: '+59170001234',
    orderId: 'order-1',
    customerName: 'Juan Pérez',
    deliveryType: 'delivery' as const,
    paymentMethod: 'qr' as const,
    items: [{ productId: 'p1', quantity: 2 }],
    promotions: [],
  };

  it('never looks up dto.orderId directly — resolves the latest active WhatsApp order independently and compares', async () => {
    // El pedido activo REAL del cliente es "order-2" (más nuevo); el agente
    // manda un orderId viejo ("order-1", lo que le dio un GET anterior).
    const currentOrder = { id: 'order-2', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(currentOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(result).toEqual({ httpStatus: 409, body: { result: 'stale_order', currentOrderId: 'order-2' } });
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('never treats a POS order (same customer, more recent) as the replacement target', async () => {
    // findActiveOrder filtra channel='whatsapp' en la query; acá simulamos
    // que "lo único activo" que la query devuelve YA es whatsapp (el POS
    // quedó afuera del WHERE) — el orderId del dto sigue siendo el correcto.
    const currentOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const ordersChain = chain(currentOrder);
    const { service } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: ordersChain,
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(ordersChain.where).toHaveBeenCalledWith('channel', '=', 'whatsapp');
  });

  it('rejects when the order already has a money signal, without cancelling it', async () => {
    const oldOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'paid', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const { service, trx, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(result).toEqual({ httpStatus: 409, body: { result: 'not_replaceable', reasonCode: 'already_paid' } });
    expect(trx.updateTable).not.toHaveBeenCalled();
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('avisa al grupo de reparto del cambio de número, solo si el reemplazo se hizo', async () => {
    const order = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: -17.78, delivery_longitude: -63.18 };
    const build = (paymentStatus: string) =>
      createService({
        dbSelectFrom: tableRouter({}),
        trxSelectFrom: tableRouter({
          customers: chain(customer),
          orders: chain({ ...order, payment_status: paymentStatus }),
          bank_qr_charges: chain([]),
          payment_attempts: chain([]),
        }),
      });

    const replaced = build('unpaid');
    await replaced.service.createReplacement({ ...dto, paymentMethod: 'cash' }, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(replaced.deliveryNotices.notifyReplaced).toHaveBeenCalledWith('order-1', 'new-order');

    const rejected = build('paid');
    await rejected.service.createReplacement(dto, 'idem-2', 'whatsapp-gateway', 'whatsapp');
    expect(rejected.deliveryNotices.notifyReplaced).not.toHaveBeenCalled();
  });

  it('rejects a rejected/pending_review payment_status too, not just paid', async () => {
    const oldOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'rejected', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const { service } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(result).toEqual({
      httpStatus: 409,
      body: { result: 'not_replaceable', reasonCode: 'payment_status_not_unpaid' },
    });
  });

  it('cancels the old order, creates the new one, links both, reuses location, and notifies after commit', async () => {
    const oldOrder = {
      id: 'order-1',
      customer_id: 'customer-1',
      status: 'confirmed',
      payment_status: 'unpaid',
      delivery_type: 'delivery',
      delivery_latitude: -17.78,
      delivery_longitude: -63.18,
    };
    const updateOrders = chain(undefined);
    const { service, trx, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder), // reused for the FOR UPDATE lookup AND the post-create re-select of the new row
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
      trxUpdateTable: jest.fn(() => updateOrders),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');

    expect(result.httpStatus).toBe(201);
    expect(result.body).toEqual({
      result: 'replaced',
      orderId: 'new-order',
      orderNumber: 'ORD-NEW',
      replacedOrderId: 'order-1',
    });

    // Vieja cancelada
    expect(updateOrders.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'cancelled', status_updated_by: 'system:replacement' }),
    );
    // Nueva creada reusando la MISMA lógica autoritativa que POST /orders
    expect(orders.createOrderInTransaction).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({ customerId: 'customer-1', channel: 'whatsapp', deliveryType: 'delivery' }),
    );
    // Vinculadas en ambos sentidos
    expect(updateOrders.set).toHaveBeenCalledWith(
      expect.objectContaining({ replaces_order_id: 'order-1' }),
    );
    expect(updateOrders.set).toHaveBeenCalledWith(
      expect.objectContaining({ replaced_by_order_id: 'new-order' }),
    );
    // Ubicación reusada (recotizada, nunca copiado el monto)
    expect(orders.applyLocationLocked).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({ id: 'order-1' }),
      { latitude: -17.78, longitude: -63.18 },
    );
    // La notificación es post-commit (fuera de la transacción), best-effort
    await Promise.resolve();
    expect(orders.findById).toHaveBeenCalledWith('new-order');
    expect(orders.notifyOrderCreated).toHaveBeenCalled();
  });

  it('reports stale_order (not not_found) when a concurrent replacement committed between the locked check and now', async () => {
    // Contra Postgres real: el SELECT ... FOR UPDATE de la transacción
    // perdedora se bloquea en la fila vieja; cuando la ganadora comitea
    // (fila ahora 'cancelled'), Postgres re-evalúa SOLO esa fila puntual
    // (EvalPlanQual) y la descarta — sin volver a escanear la tabla, así que
    // el primer SELECT nunca ve el pedido nuevo recién creado. Acá se
    // simula exactamente eso: el primer executeTakeFirst (locked) no
    // encuentra nada, el segundo (sin lock, nuevo snapshot en READ
    // COMMITTED) sí encuentra el pedido que el ganador acaba de crear.
    const newActiveOrder = { id: 'order-9', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const ordersChain = chain(undefined);
    ordersChain.executeTakeFirst = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(newActiveOrder);
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({ customers: chain(customer), orders: ordersChain }),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(result).toEqual({ httpStatus: 409, body: { result: 'stale_order', currentOrderId: 'order-9' } });
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('does not reuse location when switching delivery -> pickup', async () => {
    const oldOrder = {
      id: 'order-1',
      customer_id: 'customer-1',
      status: 'confirmed',
      payment_status: 'unpaid',
      delivery_type: 'delivery',
      delivery_latitude: -17.78,
      delivery_longitude: -63.18,
    };
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    await service.createReplacement({ ...dto, deliveryType: 'pickup' }, 'idem-1', 'whatsapp-gateway', 'whatsapp');
    expect(orders.applyLocationLocked).not.toHaveBeenCalled();
  });
});

describe('OrderReplacementService — canal web (apiClient=web)', () => {
  const dto = {
    customerPhone: '+59170001234',
    orderId: 'order-1',
    customerName: 'Juan Pérez',
    deliveryType: 'delivery' as const,
    paymentMethod: 'qr' as const,
    items: [{ productId: 'p1', quantity: 2 }],
    promotions: [],
  };

  it('resuelve/reemplaza el pedido activo filtrando por channel=web, nunca whatsapp', async () => {
    const oldOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: null, delivery_longitude: null };
    const ordersChain = chain(oldOrder);
    const { service } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: ordersChain,
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    await service.createReplacement(dto, 'idem-1', 'web', 'web');
    expect(ordersChain.where).toHaveBeenCalledWith('channel', '=', 'web');
    expect(ordersChain.where).not.toHaveBeenCalledWith('channel', '=', 'whatsapp');
  });

  it('un pedido activo de WHATSAPP es invisible para una llamada web: nunca lo cruza (not_found, no stale_order)', async () => {
    // El mock no filtra de verdad; esto representa lo que Postgres devuelve
    // cuando el único pedido activo del cliente es de otro canal: la query
    // con channel='web' no encuentra nada, así que no hay candidato alguno.
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({ customers: chain(customer), orders: chain(undefined) }),
    });

    const result = await service.createReplacement(dto, 'idem-1', 'web', 'web');
    expect(result).toEqual({ httpStatus: 404, body: { result: 'not_found' } });
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('el pedido nuevo nace con channel=web, no whatsapp, y la respuesta incluye orderNumber', async () => {
    const oldOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'pickup', delivery_latitude: null, delivery_longitude: null };
    const updateOrders = chain(undefined);
    const { service, trx, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
      trxUpdateTable: jest.fn(() => updateOrders),
    });

    const result = await service.createReplacement({ ...dto, deliveryType: 'pickup' }, 'idem-1', 'web', 'web');

    expect(result.body).toEqual({
      result: 'replaced',
      orderId: 'new-order',
      orderNumber: 'ORD-NEW',
      replacedOrderId: 'order-1',
    });
    expect(orders.createOrderInTransaction).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({ channel: 'web' }),
    );
  });

  it('no copia la ubicación del pedido viejo (evita location_conflict cuando el checkout web adjunta la suya después)', async () => {
    const oldOrder = {
      id: 'order-1',
      customer_id: 'customer-1',
      status: 'confirmed',
      payment_status: 'unpaid',
      delivery_type: 'delivery',
      delivery_latitude: -17.78,
      delivery_longitude: -63.18,
    };
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    await service.createReplacement(dto, 'idem-1', 'web', 'web');
    // A diferencia de WhatsApp (ver test "reuses location" arriba), acá
    // nunca se llama — el pedido nuevo queda awaiting_location para que el
    // checkout adjunte él mismo la ubicación que el cliente elija.
    expect(orders.applyLocationLocked).not.toHaveBeenCalled();
  });

  it('acepta paymentMethod distinto de qr (web no está restringido a QR como WhatsApp)', async () => {
    const oldOrder = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'pickup', delivery_latitude: null, delivery_longitude: null };
    const { service } = createService({
      dbSelectFrom: tableRouter({}),
      trxSelectFrom: tableRouter({
        customers: chain(customer),
        orders: chain(oldOrder),
        bank_qr_charges: chain([]),
        payment_attempts: chain([]),
      }),
    });

    const result = await service.createReplacement(
      { ...dto, deliveryType: 'pickup', paymentMethod: 'cash' },
      'idem-1',
      'web',
      'web',
    );
    expect(result.httpStatus).toBe(201);
  });

  const unpaidWithLocation = { id: 'order-1', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', delivery_type: 'delivery', delivery_latitude: -17.78, delivery_longitude: -63.18 };
  const trxFor = () => tableRouter({ customers: chain(customer), orders: chain(unpaidWithLocation), bank_qr_charges: chain([]), payment_attempts: chain([]) });

  it('asks the bank about the old QR before replacing, and retires it afterwards', async () => {
    const { service, orders, qrPayments } = createService({
      dbSelectFrom: tableRouter({ bank_qr_charges: chain([{ qr_id: 'qr-old' }]) }),
      trxSelectFrom: trxFor(),
    });

    await service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp');

    expect(qrPayments.resolveCharge).toHaveBeenCalledWith('qr-old');
    expect(qrPayments.resolveCharge.mock.invocationCallOrder[0]).toBeLessThan(orders.createOrderInTransaction.mock.invocationCallOrder[0]);
    expect(qrPayments.retireForReplacedOrder).toHaveBeenCalledWith('order-1');
  });

  it('does not replace anything when the bank check blows up', async () => {
    const { service, orders } = createService({
      dbSelectFrom: tableRouter({ bank_qr_charges: chain([{ qr_id: 'qr-old' }]) }),
      trxSelectFrom: trxFor(),
      qrPayments: { resolveCharge: jest.fn().mockRejectedValue(new Error('db_down')) },
    });

    await expect(service.createReplacement(dto, 'idem-1', 'whatsapp-gateway', 'whatsapp')).rejects.toThrow('db_down');
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('does not copy the previous location when keepPreviousLocation is false', async () => {
    const { service, orders } = createService({ dbSelectFrom: tableRouter({}), trxSelectFrom: trxFor() });

    await service.createReplacement({ ...dto, keepPreviousLocation: false }, 'idem-1', 'whatsapp-gateway', 'whatsapp');

    expect(orders.createOrderInTransaction).toHaveBeenCalled();
    expect(orders.applyLocationLocked).not.toHaveBeenCalled();
  });

  it.each([
    ['store closed by the admin', { manually_closed: true, closed_message: 'Cerrado' }, {}, 'closed'],
    ['cash disabled', { cash_enabled: false }, { paymentMethod: 'cash' as const }, 'cash_disabled'],
    ['promo mixed with items', { allow_promo_with_items: false }, { promotions: [{ promotionId: 'promo-1', quantity: 1, revision: 1 }] }, 'promo_mix_not_allowed'],
  ])('applies the same POS rules as a new order: %s', async (_label, settings, overrides, code) => {
    const { service, orders } = createService({ dbSelectFrom: tableRouter({}), trxSelectFrom: trxFor(), settings });

    await expect(service.createReplacement({ ...dto, ...overrides }, 'idem-1', 'whatsapp-gateway', 'whatsapp')).rejects.toMatchObject({ code });
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });
});

describe('OrderReplacementService.switchToCash', () => {
  const ORDER = 'order-1';
  const dto = { customerPhone: '+59170001234', orderId: ORDER };
  const qrOrder = { id: ORDER, order_number: 'ORD-0001', customer_id: 'customer-1', status: 'confirmed', payment_status: 'unpaid', payment_method: 'qr', delivery_type: 'delivery', delivery_latitude: -17.7, delivery_longitude: -63.1, notes: null };

  function setup(opts: { order?: Record<string, unknown> | undefined; charges?: unknown[]; retired?: boolean; settings?: Record<string, unknown> } = {}) {
    const order = 'order' in opts ? opts.order : qrOrder;
    const tables = () => tableRouter({ customers: chain(customer), orders: chain(order), bank_qr_charges: chain(opts.charges ?? []), payment_attempts: chain([]) });
    const ordersUpdate = chain(undefined);
    const attemptsUpdate = chain(undefined);
    const built = createService({
      dbSelectFrom: tables(),
      trxSelectFrom: tables(),
      trxUpdateTable: jest.fn((table: string) => (table === 'orders' ? ordersUpdate : attemptsUpdate)),
      qrPayments: { retireForReplacedOrder: jest.fn().mockResolvedValue(opts.retired ?? true) },
      settings: opts.settings,
    });
    return { ...built, ordersUpdate, attemptsUpdate };
  }

  it('anula el QR en el banco, pasa el mismo pedido a efectivo y avisa como un pedido en efectivo', async () => {
    const { service, qrPayments, orders, ordersUpdate, attemptsUpdate } = setup();
    await expect(service.switchToCash(dto, 'whatsapp')).resolves.toEqual({ result: 'switched' });
    expect(qrPayments.retireForReplacedOrder).toHaveBeenCalledWith(ORDER);
    expect(ordersUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ payment_method: 'cash' }));
    expect(ordersUpdate.set.mock.calls[0][0]).not.toHaveProperty('payment_status');
    expect(attemptsUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ review_status: 'rejected' }));
    expect(orders.sendQrConfirmationAfterQuote).toHaveBeenCalledWith(ORDER);
    expect(orders.createOrderInTransaction).not.toHaveBeenCalled();
  });

  it('si el banco no confirma la anulación, el pedido sigue en QR', async () => {
    const { service, ordersUpdate, orders } = setup({ retired: false });
    await expect(service.switchToCash(dto, 'whatsapp')).resolves.toEqual({ result: 'qr_not_annulled' });
    expect(ordersUpdate.set).not.toHaveBeenCalled();
    expect(orders.sendQrConfirmationAfterQuote).not.toHaveBeenCalled();
  });

  it('con un pago detectado no anula ni cambia nada', async () => {
    const { service, qrPayments, ordersUpdate } = setup({ charges: [{ qr_id: 'qr-1', status: 'confirmed', paid_detected_at: new Date() }] });
    await expect(service.switchToCash(dto, 'whatsapp')).resolves.toEqual({ result: 'not_switchable', reasonCode: 'payment_in_progress' });
    expect(qrPayments.retireForReplacedOrder).not.toHaveBeenCalled();
    expect(ordersUpdate.set).not.toHaveBeenCalled();
  });

  it('repetir sobre un pedido ya en efectivo responde switched sin volver a avisar', async () => {
    const { service, qrPayments, orders } = setup({ order: { ...qrOrder, payment_method: 'cash' } });
    await expect(service.switchToCash(dto, 'whatsapp')).resolves.toEqual({ result: 'switched' });
    expect(qrPayments.retireForReplacedOrder).not.toHaveBeenCalled();
    expect(orders.sendQrConfirmationAfterQuote).not.toHaveBeenCalled();
  });

  it.each([
    ['el efectivo está apagado en el POS', { settings: { cash_enabled: false } }, { result: 'not_switchable', reasonCode: 'cash_disabled' }],
    ['el pedido ya está pagado', { order: { ...qrOrder, payment_status: 'paid' } }, { result: 'not_switchable', reasonCode: 'already_paid' }],
    ['no hay pedido activo', { order: undefined }, { result: 'not_found' }],
    ['el último pedido es otro', { order: { ...qrOrder, id: 'order-2' } }, { result: 'stale_order', currentOrderId: 'order-2' }],
  ])('no toca el QR cuando %s', async (_caso, opts, expected) => {
    const { service, qrPayments, ordersUpdate } = setup(opts);
    await expect(service.switchToCash(dto, 'whatsapp')).resolves.toEqual(expected);
    expect(qrPayments.retireForReplacedOrder).not.toHaveBeenCalled();
    expect(ordersUpdate.set).not.toHaveBeenCalled();
  });
});
