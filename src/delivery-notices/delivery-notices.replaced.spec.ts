import { DeliveryNoticesService } from './delivery-notices.service';

const anterior = { order_number: 'ORD-0149', smarky_delivery_id: null, smarky_delivery_status: null };

const nuevo = {
  order_number: 'ORD-0154',
  replaces_order_id: 'old-id',
  customer_name: 'Thiago',
  customer_phone: '59170000000',
  delivery_type: 'delivery',
  payment_method: 'cash',
  payment_status: 'unpaid',
  notes: null,
  delivery_quote_status: 'quoted',
  delivery_base_amount: '12',
  delivery_surcharge_amount: '0',
  subtotal_amount: '40',
  total_amount: '52',
  delivery_fee_paid: false,
  latitude: -17.8,
  longitude: -63.18,
  distance_meters: null,
};

function crear(
  opts: {
    previous?: object;
    next?: object;
    messageId?: string;
    smarky?: { enabled: boolean; notifyOwnDrivers: boolean; dispatchForOrder: jest.Mock };
  } = {},
) {
  const consulta = (filtro: (id: string) => unknown, filas: unknown[] = []) => {
    let id = '';
    const q: Record<string, jest.Mock> = {};
    for (const m of ['leftJoin', 'select']) q[m] = jest.fn(() => q);
    q.where = jest.fn((columna: string, _op: string, valor: string) => {
      if (columna.endsWith('id') || columna === 'target_ref') id = valor;
      return q;
    });
    q.executeTakeFirst = jest.fn(async () => filtro(id));
    q.execute = jest.fn().mockResolvedValue(filas);
    return q;
  };
  const db = {
    selectFrom: jest.fn((tabla: string) => {
      if (tabla === 'order_items') return consulta(() => undefined, [{ product_name_snapshot: 'Lomito', quantity: 2 }]);
      if (tabla === 'order_promotions') return consulta(() => undefined);
      if (tabla === 'notification_jobs') {
        return consulta(() => (opts.messageId ? { external_message_id: opts.messageId } : undefined));
      }
      return consulta((id) => (id === 'old-id' ? { ...anterior, ...opts.previous } : { ...nuevo, ...opts.next }));
    }),
  };
  const notify = jest.fn().mockResolvedValue(undefined);
  const service = new DeliveryNoticesService(db as never, { notifyNow: notify } as never, opts.smarky as never);
  return { service, notify };
}

describe('aviso del pedido que reemplaza a otro', () => {
  it('el mensaje del nuevo dice en una línea a cuál reemplaza y borra el del anterior', async () => {
    const { service, notify } = crear({ messageId: '812' });

    await service.notifyReplaced('old-id', 'new-id');
    await service.notifyConfirmed('new-id');

    expect(notify).toHaveBeenCalledTimes(1);
    const { kind, payload } = notify.mock.calls[0][0];
    expect(kind).toBe('delivery_notice');
    expect(payload.deleteMessageId).toBe('812');
    expect(payload.text.split('\n').slice(0, 3)).toEqual(['ORD-0154', 'Reemplaza a ORD-0149 (anulado)', '']);
  });

  it('lo dice aunque el anterior nunca se haya anunciado, sin pedir ningún borrado', async () => {
    const { service, notify } = crear();

    await service.notifyConfirmed('new-id');

    const { payload } = notify.mock.calls[0][0];
    expect(payload.text).toContain('Reemplaza a ORD-0149 (anulado)');
    expect(payload).not.toHaveProperty('deleteMessageId');
  });

  it('si el nuevo todavía no sale al grupo, borra el anterior y avisa en una línea', async () => {
    const { service, notify } = crear({ messageId: '812', next: { payment_method: 'qr' } });

    await service.notifyReplaced('old-id', 'new-id');

    expect(notify).toHaveBeenCalledWith({
      channel: 'telegram',
      kind: 'order_replaced_alert',
      targetRef: 'new-id',
      payload: {
        chatRef: 'delivery-group',
        text: 'ORD-0149 anulado: cambió a ORD-0154. No entregar.',
        deleteMessageId: '812',
      },
    });
  });

  it('marca que el nuevo es para recoger', async () => {
    const { service, notify } = crear({ messageId: '812', next: { delivery_type: 'pickup' } });

    await service.notifyReplaced('old-id', 'new-id');

    expect(notify.mock.calls[0][0].payload.text).toBe(
      'ORD-0149 anulado: cambió a ORD-0154 (para recoger). No entregar.',
    );
  });

  it('no escribe nada si el nuevo no sale todavía y el grupo nunca supo del anterior', async () => {
    const { service, notify } = crear({ next: { payment_method: 'qr' } });

    await service.notifyReplaced('old-id', 'new-id');

    expect(notify).not.toHaveBeenCalled();
  });

  it('advierte que hay que cancelar en la plataforma una entrega anterior que sigue viva', async () => {
    const { service, notify } = crear({ previous: { smarky_delivery_id: 'd-1', smarky_delivery_status: 'searching' } });

    await service.notifyConfirmed('new-id');

    expect(notify.mock.calls[0][0].payload.text).toContain('⚠️ Cancelar ORD-0149 en la plataforma de reparto');
  });

  it('borra el anterior aunque el nuevo lo tome la plataforma y no se anuncie en el grupo', async () => {
    const smarky = { enabled: true, notifyOwnDrivers: false, dispatchForOrder: jest.fn().mockResolvedValue('dispatched') };
    const { service, notify } = crear({ messageId: '812', smarky });

    await service.notifyConfirmed('new-id');

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: 'order_replaced_alert', payload: { deleteMessageId: '812' } });
  });

  it('nunca lanza si el aviso falla', async () => {
    const { service, notify } = crear({ messageId: '812', next: { payment_method: 'qr' } });
    notify.mockRejectedValue(new Error('gateway down'));

    await expect(service.notifyReplaced('old-id', 'new-id')).resolves.toBeUndefined();
  });
});
