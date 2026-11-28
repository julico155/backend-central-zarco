import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Kysely, Transaction } from 'kysely';
import { KYSELY } from '../database/database.module';
import { Database } from '../database/types';
import {
  DomainException,
  NotFoundDomainError,
  ValidationError,
} from '../common/exceptions/domain-exception';
import { OperationalSettingsService } from '../operational-settings/operational-settings.service';
import { DeliveryTariffService } from './delivery-tariff.service';
import { DISTANCE_SERVICE, DistanceService } from './distance/distance.service';
import { QuoteDeliveryDto } from './dto/quote-delivery.dto';
import { PlatformQuoteService } from './platform-quote.service';
import { composeStandaloneQuote } from './standalone-quote';

export interface StandaloneQuoteResponse {
  id: string;
  status: 'quoted' | 'manual_quote' | 'failed';
  distanceMeters: number | null;
  /** Tarifa de la banda (sin recargo). */
  feeAmount: number | null;
  /** Recargo por lluvia vigente al cotizar (0 si no hay). null si no hubo tarifa automática. */
  surchargeAmount: number | null;
  /** feeAmount + surchargeAmount: el monto final real de delivery. null si no hubo tarifa automática. */
  totalAmount: number | null;
  errorCode: string | null;
}

export interface OrderQuoteResponse {
  result: 'applied' | 'already_applied' | 'pending_manual';
  orderId: string;
  deliveryDistanceMeters: number | null;
  deliveryBaseAmount: number | null;
  deliverySurchargeAmount: number | null;
  totalAmount: number | null;
  status: string;
  deliveryQuoteStatus: string | null;
}

type CustomerQuote =
  | {
      ok: true;
      meters: number;
      source: 'mapbox' | 'straight_line';
      feeAmount: number;
      surchargeAmount: number;
    }
  | {
      ok: false;
      meters: number | null;
      source: 'mapbox' | 'straight_line' | null;
      /** `manualQuote`: lo cotiza una persona; si es false, la cotización falló. */
      manualQuote: boolean;
      errorCode: string;
    };

/**
 * Cotización de delivery. Portado de apply_delivery_quote_v3 /
 * apply_manual_delivery_quote_v2 / mark_delivery_quote_result_v2
 * (saas_smarky) — mismas guardas y mismo orden de operaciones, adaptado al
 * esquema nuevo (orders.delivery_base_amount/delivery_surcharge_amount ya
 * separados).
 *
 * Con el reparto por plataforma (`DELIVERY_PROVIDER=smarky`) el tarifario y el
 * modo lluvia salen de ella; sin plataforma, de las bandas y el recargo del POS.
 */
@Injectable()
export class DeliveryService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<Database>,
    private readonly tariff: DeliveryTariffService,
    @Inject(DISTANCE_SERVICE) private readonly distance: DistanceService,
    private readonly operationalSettings: OperationalSettingsService,
    private readonly platform: PlatformQuoteService,
  ) {}

  /** POST /delivery/quotes — standalone, sin pedido asociado todavía. */
  async quoteStandalone(
    dto: QuoteDeliveryDto,
    idempotencyKey: string,
  ): Promise<StandaloneQuoteResponse> {
    const existing = await this.db
      .selectFrom('delivery_quote_requests')
      .selectAll()
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst();
    if (existing) return toStandaloneResponse(existing);

    // Si la plataforma no responde, esto lanza y NO se guarda nada: el reintento
    // con la misma Idempotency-Key vuelve a cotizar.
    const quote = await this.quoteForCustomer({
      latitude: dto.latitude,
      longitude: dto.longitude,
    });

    const values = quote.ok
      ? {
          idempotency_key: idempotencyKey,
          latitude: dto.latitude,
          longitude: dto.longitude,
          status: 'quoted' as const,
          distance_meters: quote.meters,
          distance_source: quote.source,
          fee_amount: quote.feeAmount.toFixed(2),
          surcharge_amount: quote.surchargeAmount.toFixed(2),
          error_code: null,
        }
      : {
          idempotency_key: idempotencyKey,
          latitude: dto.latitude,
          longitude: dto.longitude,
          status: (quote.manualQuote ? 'manual_quote' : 'failed') as 'manual_quote' | 'failed',
          distance_meters: quote.manualQuote ? quote.meters : null,
          distance_source: quote.manualQuote ? quote.source : null,
          fee_amount: null,
          surcharge_amount: null,
          error_code: quote.errorCode,
        };

    const inserted = await this.db
      .insertInto('delivery_quote_requests')
      .values(values)
      .onConflict((oc) => oc.column('idempotency_key').doNothing())
      .returningAll()
      .executeTakeFirst();

    if (inserted) return toStandaloneResponse(inserted);

    // Perdió la carrera del INSERT: otra request con la misma key ya escribió.
    const winner = await this.db
      .selectFrom('delivery_quote_requests')
      .selectAll()
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirstOrThrow();
    return toStandaloneResponse(winner);
  }

  /**
   * POST /orders/:id/delivery/quote — atado a pedido, dispara tras attach de
   * GPS (ver OrdersService.attachLocation). Aplica tarifa + recargo por
   * lluvia CONGELADO en la misma transacción, o marca 'pending_manual' si
   * excede el techo automático.
   */
  async quoteForOrder(orderId: string): Promise<OrderQuoteResponse> {
    return this.db.transaction().execute((trx) => this.quoteForOrderInTransaction(trx, orderId));
  }

  /**
   * Mismo cuerpo que `quoteForOrder`, dentro de una transacción ajena: lo usa
   * `OrdersService.applyLocationLocked` para guardar la ubicación y cotizar de
   * forma atómica. Otra conexión bloqueando la misma fila (FOR UPDATE) se
   * quedaría esperando a la del llamador, por eso no abre transacción propia.
   */
  async quoteForOrderInTransaction(
    trx: Transaction<Database>,
    orderId: string,
  ): Promise<OrderQuoteResponse> {
    {
      const order = await trx
        .selectFrom('orders')
        .selectAll()
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new NotFoundDomainError('order', orderId);

      if (order.delivery_type !== 'delivery') {
        throw new ValidationError('El pedido no es de delivery.');
      }
      if (order.delivery_pricing !== 'dynamic') {
        throw new ValidationError('El pedido no usa pricing dinámico de delivery.');
      }

      // Idempotencia: una cotización ya cerrada NUNCA se recalcula.
      if (order.delivery_quote_status === 'quoted') {
        return {
          result: 'already_applied',
          orderId: order.id,
          deliveryDistanceMeters: order.delivery_distance_meters,
          deliveryBaseAmount:
            order.delivery_base_amount === null ? null : Number(order.delivery_base_amount),
          deliverySurchargeAmount: Number(order.delivery_surcharge_amount),
          totalAmount: Number(order.total_amount),
          status: order.status,
          deliveryQuoteStatus: order.delivery_quote_status,
        };
      }

      if (
        order.status !== 'awaiting_location' ||
        order.delivery_quote_status === null ||
        !['pending', 'failed'].includes(order.delivery_quote_status)
      ) {
        throw new DomainException(
          'order_not_quotable',
          HttpStatus.CONFLICT,
          `El pedido no está en un estado cotizable (status=${order.status}, quote=${order.delivery_quote_status}).`,
        );
      }

      if (order.delivery_latitude === null || order.delivery_longitude === null) {
        throw new ValidationError('El pedido todavía no tiene ubicación adjunta.');
      }

      const quote = await this.quoteForCustomer(
        { latitude: order.delivery_latitude, longitude: order.delivery_longitude },
        trx,
      );

      if (!quote.ok) {
        // Por encima del techo: NO se escribe delivery_amount (un delivery en
        // Bs 0 sería un total incorrecto). Queda pending_manual, vivo.
        await trx
          .updateTable('orders')
          .set({ delivery_quote_status: 'pending_manual', delivery_distance_meters: quote.meters })
          .where('id', '=', order.id)
          .execute();

        return {
          result: 'pending_manual',
          orderId: order.id,
          deliveryDistanceMeters: quote.meters,
          deliveryBaseAmount: null,
          deliverySurchargeAmount: null,
          totalAmount: Number(order.total_amount),
          status: order.status,
          deliveryQuoteStatus: 'pending_manual',
        };
      }

      // EL CONGELADO: dentro de la misma transacción, con el pedido bloqueado.
      const { meters, feeAmount, surchargeAmount: surcharge } = quote;
      const totalAmount = Number(order.subtotal_amount) + feeAmount + surcharge;

      await trx
        .updateTable('orders')
        .set({
          delivery_distance_meters: meters,
          delivery_base_amount: feeAmount.toFixed(2),
          delivery_surcharge_amount: surcharge.toFixed(2),
          total_amount: totalAmount.toFixed(2),
          delivery_quote_status: 'quoted',
          status: 'confirmed',
          confirmed_at: order.confirmed_at ?? new Date(),
        })
        .where('id', '=', order.id)
        .execute();

      return {
        result: 'applied',
        orderId: order.id,
        deliveryDistanceMeters: meters,
        deliveryBaseAmount: feeAmount,
        deliverySurchargeAmount: surcharge,
        totalAmount,
        status: 'confirmed',
        deliveryQuoteStatus: 'quoted',
      };
    }
  }

  /** POST /orders/:id/delivery/quote/manual — staff fija el monto a mano (solo por encima del techo). */
  async setManualQuote(orderId: string, amount: number): Promise<OrderQuoteResponse> {
    const MAX_MANUAL_AMOUNT = 500;

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ValidationError('El monto debe ser un número finito mayor que cero.');
    }
    if (amount > MAX_MANUAL_AMOUNT) {
      throw new ValidationError(`El monto excede el máximo de ${MAX_MANUAL_AMOUNT}.`);
    }
    if (Math.round(amount * 100) / 100 !== amount) {
      throw new ValidationError('El monto admite como mucho 2 decimales.');
    }

    return this.db.transaction().execute(async (trx) => {
      const order = await trx
        .selectFrom('orders')
        .selectAll()
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new NotFoundDomainError('order', orderId);

      if (order.delivery_type !== 'delivery') {
        throw new ValidationError('El pedido no es de delivery.');
      }
      if (order.delivery_pricing !== 'dynamic') {
        throw new ValidationError('El pedido no usa pricing dinámico de delivery.');
      }

      // Con la plataforma, un pedido solo queda pending_manual porque ELLA no cubre el
      // destino: el techo de las bandas del POS no aplica.
      if (!this.platform.enabled) {
        const cap = await this.tariff.maxAutomaticMeters(trx);
        if (order.delivery_distance_meters === null || order.delivery_distance_meters <= cap) {
          throw new DomainException(
            'manual_quote_not_applicable',
            HttpStatus.CONFLICT,
            `La cotización manual solo aplica por encima del techo automático (${cap} m).`,
          );
        }
      }

      if (order.delivery_quote_status === 'quoted') {
        return {
          result: 'already_applied',
          orderId: order.id,
          deliveryDistanceMeters: order.delivery_distance_meters,
          deliveryBaseAmount:
            order.delivery_base_amount === null ? null : Number(order.delivery_base_amount),
          deliverySurchargeAmount: Number(order.delivery_surcharge_amount),
          totalAmount: Number(order.total_amount),
          status: order.status,
          deliveryQuoteStatus: order.delivery_quote_status,
        };
      }

      if (order.delivery_quote_status !== 'pending_manual') {
        throw new DomainException(
          'order_not_pending_manual',
          HttpStatus.CONFLICT,
          `El pedido no está en pending_manual (quote=${order.delivery_quote_status}).`,
        );
      }
      if (order.status !== 'awaiting_location') {
        throw new DomainException(
          'order_not_quotable',
          HttpStatus.CONFLICT,
          `El pedido no está en awaiting_location (status=${order.status}).`,
        );
      }

      // Con la plataforma el recargo del POS no existe: el monto manual es el envío completo.
      const surcharge = this.platform.enabled
        ? 0
        : posRainSurcharge(await this.operationalSettings.getRow());
      const totalAmount = Number(order.subtotal_amount) + amount + surcharge;

      await trx
        .updateTable('orders')
        .set({
          delivery_base_amount: amount.toFixed(2),
          delivery_surcharge_amount: surcharge.toFixed(2),
          total_amount: totalAmount.toFixed(2),
          delivery_quote_status: 'quoted',
          status: 'confirmed',
          confirmed_at: order.confirmed_at ?? new Date(),
        })
        .where('id', '=', order.id)
        .execute();

      return {
        result: 'applied',
        orderId: order.id,
        deliveryDistanceMeters: order.delivery_distance_meters,
        deliveryBaseAmount: amount,
        deliverySurchargeAmount: surcharge,
        totalAmount,
        status: 'confirmed',
        deliveryQuoteStatus: 'quoted',
      };
    });
  }

  /**
   * Precio de envío hasta un destino, de UNA sola fuente: la plataforma de reparto
   * (tarifario y modo lluvia suyos) o, sin ella, las bandas y la lluvia del POS.
   * Lanza si la plataforma está encendida y no responde: nunca se cae al POS.
   */
  private async quoteForCustomer(
    destination: { latitude: number; longitude: number },
    trx?: Transaction<Database>,
  ): Promise<CustomerQuote> {
    if (this.platform.enabled) {
      const platform = await this.platform.quote(destination);
      if (!platform.ok) {
        return {
          ok: false,
          meters: platform.distanceMeters,
          source: platform.distanceMeters === null ? null : 'mapbox',
          manualQuote: true,
          errorCode: platform.errorCode,
        };
      }
      return {
        ok: true,
        meters: platform.distanceMeters,
        source: 'mapbox',
        feeAmount: platform.baseAmount,
        surchargeAmount: platform.surchargeAmount,
      };
    }

    const settings = await this.operationalSettings.getRow();
    const origin = this.requireRestaurantOrigin(settings);
    const { meters, source } = await this.distance.metersBetween(origin, destination);
    const fee = await this.tariff.feeForMeters(meters, trx);
    const amounts = composeStandaloneQuote(fee, {
      enabled: settings.rain_surcharge_enabled,
      amount: Number(settings.rain_surcharge_amount),
    });
    if (!fee.ok || !amounts) {
      const reason = fee.ok ? 'invalid_distance' : fee.reason;
      return {
        ok: false,
        meters,
        source,
        manualQuote: reason === 'manual_quote',
        errorCode: reason,
      };
    }
    return {
      ok: true,
      meters,
      source,
      feeAmount: amounts.feeAmount,
      surchargeAmount: amounts.surchargeAmount,
    };
  }

  private requireRestaurantOrigin(settings: {
    restaurant_latitude: number | null;
    restaurant_longitude: number | null;
  }) {
    if (settings.restaurant_latitude === null || settings.restaurant_longitude === null) {
      throw new DomainException(
        'restaurant_location_not_configured',
        HttpStatus.INTERNAL_SERVER_ERROR,
        'Faltan las coordenadas del restaurante en operational_settings.',
      );
    }
    return { latitude: settings.restaurant_latitude, longitude: settings.restaurant_longitude };
  }
}

function posRainSurcharge(settings: {
  rain_surcharge_enabled: boolean;
  rain_surcharge_amount: string;
}): number {
  return settings.rain_surcharge_enabled ? Number(settings.rain_surcharge_amount) : 0;
}

function toStandaloneResponse(row: {
  id: string;
  status: string;
  distance_meters: number | null;
  fee_amount: string | null;
  surcharge_amount: string | null;
  error_code: string | null;
}): StandaloneQuoteResponse {
  const feeAmount = row.fee_amount === null ? null : Number(row.fee_amount);
  // Filas anteriores a la columna: surcharge null = sin recargo.
  const surchargeAmount = feeAmount === null ? null : Number(row.surcharge_amount ?? 0);
  return {
    id: row.id,
    status: row.status as StandaloneQuoteResponse['status'],
    distanceMeters: row.distance_meters,
    feeAmount,
    surchargeAmount,
    totalAmount:
      feeAmount === null || surchargeAmount === null
        ? null
        : Math.round((feeAmount + surchargeAmount) * 100) / 100,
    errorCode: row.error_code,
  };
}
