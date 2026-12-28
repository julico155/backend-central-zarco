import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Kysely } from 'kysely';
import { KYSELY } from '../database/database.module';
import { Database, OrderPromotionComponentSnapshot } from '../database/types';
import { SmarkyDeliveryService } from '../delivery/smarky/smarky-delivery.service';
import { isAbandonedDeliveryStatus } from '../delivery/smarky/smarky-status';
import { NotificationsOutService } from '../notifications-out/notifications-out.service';
import {
  buildCancelledNotice,
  buildDeliveryNotice,
  DeliveryNoticeItem,
  mergeNoticeItems,
  ReplacedOrder,
} from './delivery-notice';

@Injectable()
export class DeliveryNoticesService {
  private readonly logger = new Logger(DeliveryNoticesService.name);

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<Database>,
    private readonly notifications: NotificationsOutService,
    /** Reparto por la plataforma central (DELIVERY_PROVIDER=smarky). Sin él, o con proveedor interno, todo sigue igual. */
    @Optional() private readonly smarky?: SmarkyDeliveryService,
  ) {}

  /**
   * Un pedido reemplazó a otro (cambia el número). Lo normal es que lo diga el propio aviso del nuevo (ver
   * `notifyConfirmed`). Solo si el nuevo todavía no sale al grupo (falta ubicación o pago, o es para recoger) y el
   * anterior sí se había anunciado, va una línea suelta y se borra aquel mensaje. Best-effort: nunca lanza.
   */
  async notifyReplaced(oldOrderId: string, newOrderId: string): Promise<void> {
    try {
      const next = await this.db
        .selectFrom('orders')
        .select(['order_number', 'delivery_type', 'payment_method', 'delivery_quote_status'])
        .where('id', '=', newOrderId)
        .executeTakeFirst();
      if (!next) return;
      // Un efectivo ya cotizado sale ahora mismo con su propio aviso.
      const announcedNow =
        next.delivery_type === 'delivery' && next.delivery_quote_status === 'quoted' && next.payment_method === 'cash';
      if (announcedNow) return;
      const replaced = await this.findReplaced(oldOrderId);
      if (replaced) {
        await this.sendCancelledNotice(replaced, newOrderId, next.order_number, next.delivery_type !== 'delivery');
      }
    } catch {
      this.logger.warn(`replacement_notice_failed orderId=${newOrderId}`);
    }
  }

  /** Nunca lanza: sin estos datos el aviso del pedido nuevo tiene que salir igual. */
  private async findReplaced(oldOrderId: string): Promise<(ReplacedOrder & { messageId: string | null }) | null> {
    try {
      const [previous, notice] = await Promise.all([
        this.db
          .selectFrom('orders')
          .select(['order_number', 'smarky_delivery_id', 'smarky_delivery_status'])
          .where('id', '=', oldOrderId)
          .executeTakeFirst(),
        this.db
          .selectFrom('notification_jobs')
          .select('external_message_id')
          .where('kind', '=', 'delivery_notice')
          .where('target_ref', '=', oldOrderId)
          .where('status', '=', 'sent')
          .executeTakeFirst(),
      ]);
      if (!previous) return null;
      return {
        orderNumber: previous.order_number,
        stillOnPlatform:
          previous.smarky_delivery_id !== null && !isAbandonedDeliveryStatus(previous.smarky_delivery_status),
        messageId: notice?.external_message_id ?? null,
      };
    } catch {
      this.logger.warn(`replaced_order_lookup_failed orderId=${oldOrderId}`);
      return null;
    }
  }

  /** Si el grupo nunca supo del anterior y la plataforma no lo tiene, no hay nada que corregir. */
  private async sendCancelledNotice(
    replaced: ReplacedOrder & { messageId: string | null },
    newOrderId: string,
    newOrderNumber: string,
    nowPickup: boolean,
  ): Promise<void> {
    if (!replaced.messageId && !replaced.stillOnPlatform) return;
    await this.notifications.notifyNow({
      channel: 'telegram',
      kind: 'order_replaced_alert',
      targetRef: newOrderId,
      payload: {
        chatRef: 'delivery-group',
        text: buildCancelledNotice(replaced, newOrderNumber, nowPickup),
        ...(replaced.messageId ? { deleteMessageId: replaced.messageId } : {}),
      },
    });
  }

  /**
   * Best-effort. Para QR/split, siempre posterior al commit de pago — la
   * elegibilidad se vuelve a comprobar aquí para que una pata QR de un split
   * nunca anuncie un pedido que aún no está completamente pagado. Para
   * payment_method='cash' no hay pago que esperar (se cobra contra entrega):
   * alcanza con que la cotización ya sea definitiva, por eso este método
   * también se llama justo después de cotizar (ver
   * `OrdersService.sendQrConfirmationAfterQuote`), no solo tras el pago.
   */
  async notifyConfirmed(orderId: string): Promise<void> {
    try {
      const order = await this.db
        .selectFrom('orders')
        .leftJoin('customers', 'customers.id', 'orders.customer_id')
        .select([
          'orders.id as id',
          'orders.order_number as order_number',
          'orders.customer_name as customer_name',
          'customers.phone as customer_phone',
          'orders.delivery_type as delivery_type',
          'orders.payment_method as payment_method',
          'orders.payment_status as payment_status',
          'orders.notes as notes',
          'orders.delivery_quote_status as delivery_quote_status',
          'orders.delivery_base_amount as delivery_base_amount',
          'orders.delivery_surcharge_amount as delivery_surcharge_amount',
          'orders.subtotal_amount as subtotal_amount',
          'orders.total_amount as total_amount',
          'orders.delivery_fee_paid as delivery_fee_paid',
          'orders.delivery_latitude as latitude',
          'orders.delivery_longitude as longitude',
          'orders.delivery_distance_meters as distance_meters',
          'orders.replaces_order_id as replaces_order_id',
        ])
        .where('orders.id', '=', orderId)
        .executeTakeFirst();

      if (!order) {
        this.logger.warn(`delivery_notice_order_not_found orderId=${orderId}`);
        return;
      }
      if (
        order.delivery_type !== 'delivery' ||
        order.delivery_quote_status !== 'quoted' ||
        (order.payment_method !== 'cash' && order.payment_status !== 'paid') ||
        order.latitude === null ||
        order.longitude === null
      ) {
        return;
      }

      // Reparto por la plataforma central: si ella toma el pedido, el cliente recibe el link de
      // seguimiento y NO se avisa al grupo de repartidores propios (no se avisa dos veces). Si la
      // plataforma falla o no aplica, sigue el aviso al grupo de siempre para no perder el pedido.
      const replaced = order.replaces_order_id ? await this.findReplaced(order.replaces_order_id) : null;
      let alsoOnPlatform = false;
      if (this.smarky?.enabled) {
        const dispatch = await this.smarky.dispatchForOrder(orderId);
        if (dispatch === 'dispatched' || dispatch === 'in_progress') {
          // Transición: con SMARKY_NOTIFY_OWN_DRIVERS=true el aviso al grupo sale igual (más una línea).
          if (!this.smarky.notifyOwnDrivers) {
            // El nuevo no se anuncia en el grupo, pero el aviso del anterior no puede quedar ahí.
            if (replaced) await this.sendCancelledNotice(replaced, orderId, order.order_number, false);
            return;
          }
          alsoOnPlatform = true;
        }
      }

      const [orderItems, promotions] = await Promise.all([
        this.db
          .selectFrom('order_items')
          .select(['product_name_snapshot', 'quantity'])
          .where('order_id', '=', orderId)
          .execute(),
        this.db
          .selectFrom('order_promotions')
          .select(['combo_quantity', 'components_snapshot'])
          .where('order_id', '=', orderId)
          .execute(),
      ]);

      const items = mergeNoticeItems([
        ...orderItems.map((item) => ({ name: item.product_name_snapshot, quantity: item.quantity })),
        ...promotionItems(promotions),
      ]);
      const deliveryAmount = Number(order.delivery_base_amount) + Number(order.delivery_surcharge_amount);
      const notice = buildDeliveryNotice({
        orderNumber: order.order_number,
        customerName: order.customer_name,
        customerPhone: order.customer_phone ?? '',
        items,
        deliveryAmount,
        subtotalAmount: Number(order.subtotal_amount),
        isCash: order.payment_method === 'cash',
        deliveryFeePaid: order.delivery_fee_paid,
        customerNote: order.notes,
        latitude: order.latitude,
        longitude: order.longitude,
        distanceMeters: order.distance_meters,
        replaced: replaced ?? undefined,
      });
      // Sin link ni código: Telegram es un grupo, no un canal privado con el cliente.
      const text = alsoOnPlatform ? `${notice}\n\nTambién está en la plataforma de reparto.` : notice;

      await this.notifications.notifyNow({
        channel: 'telegram',
        kind: 'delivery_notice',
        targetRef: orderId,
        payload: {
          chatRef: 'delivery-group',
          text,
          ...(replaced?.messageId ? { deleteMessageId: replaced.messageId } : {}),
        },
      });
      this.logger.log(`delivery_notice_queued orderId=${orderId} orderNumber=${order.order_number}`);
    } catch {
      // El payload contiene PII; este log deliberadamente no incluye error, texto ni coordenadas.
      this.logger.warn(`delivery_notice_failed orderId=${orderId}`);
    }
  }
}

function promotionItems(
  promotions: Array<{ combo_quantity: number; components_snapshot: OrderPromotionComponentSnapshot[] }>,
): DeliveryNoticeItem[] {
  const items: DeliveryNoticeItem[] = [];
  for (const promotion of promotions) {
    for (const component of promotion.components_snapshot) {
      items.push({ name: component.name, quantity: component.quantity * promotion.combo_quantity });
    }
  }
  return items;
}
