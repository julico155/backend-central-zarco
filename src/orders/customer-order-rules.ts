import { HttpStatus } from '@nestjs/common';
import { DomainException, StoreClosedError } from '../common/exceptions/domain-exception';
import { OrderPaymentMethod } from '../database/types';

/**
 * Reglas operativas que el admin mueve desde el POS (ver operational_settings) y que aplican a todo pedido que arma un
 * cliente, sea nuevo o el reemplazo de uno anterior.
 */
export function assertCustomerOrderRules(
  settings: {
    manually_closed?: boolean;
    closed_message?: string | null;
    cash_enabled?: boolean;
    allow_promo_with_items?: boolean;
  },
  order: { paymentMethod: OrderPaymentMethod; items: unknown[]; promotions?: unknown[] },
): void {
  if (settings.manually_closed) throw new StoreClosedError(settings.closed_message ?? undefined);
  if (settings.cash_enabled === false && order.paymentMethod === 'cash') {
    throw new DomainException(
      'cash_disabled',
      HttpStatus.CONFLICT,
      'Por ahora no estamos recibiendo pagos en efectivo. Paga con QR, por favor.',
    );
  }
  if (
    settings.allow_promo_with_items === false &&
    order.items.length > 0 &&
    (order.promotions?.length ?? 0) > 0
  ) {
    throw new DomainException(
      'promo_mix_not_allowed',
      HttpStatus.CONFLICT,
      'Las promociones no se pueden combinar con otros productos en el mismo pedido.',
    );
  }
}
