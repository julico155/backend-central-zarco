import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DomainException } from '../common/exceptions/domain-exception';
import { SmarkyApiError, SmarkyClient } from './smarky/smarky-client';
import { SMARKY_CLIENT } from './smarky/smarky-delivery.service';
import { SmarkyQuote } from './smarky/smarky.types';

export type PlatformQuoteResult =
  | { ok: true; distanceMeters: number; baseAmount: number; surchargeAmount: number }
  /** La plataforma no cubre ese destino: lo resuelve una persona, nunca se calcula un precio. */
  | { ok: false; distanceMeters: number | null; errorCode: 'out_of_coverage' | 'no_route' };

/**
 * Precio de envío al cliente cuando el reparto es por la plataforma: tarifario y modo lluvia salen
 * SOLO de ella, para que el cliente vea lo mismo que cobra la moto. Las bandas y el recargo por
 * lluvia del POS no intervienen, tampoco como respaldo: si la plataforma no responde, no hay precio.
 */
@Injectable()
export class PlatformQuoteService {
  private readonly logger = new Logger(PlatformQuoteService.name);

  constructor(@Inject(SMARKY_CLIENT) private readonly client: SmarkyClient | null) {}

  /** `DELIVERY_PROVIDER=smarky` con credenciales. Apagado = tarifario y lluvia del POS. */
  get enabled(): boolean {
    return this.client !== null;
  }

  async quote(destination: { latitude: number; longitude: number }): Promise<PlatformQuoteResult> {
    if (!this.client) throw unavailable();

    let quote: SmarkyQuote;
    try {
      quote = await this.client.quoteForCustomer(destination);
    } catch (error) {
      const code = error instanceof SmarkyApiError ? error.code : 'unexpected_error';
      if (error instanceof SmarkyApiError && (code === 'out_of_coverage' || code === 'no_route')) {
        const meters = Number(error.details?.distanceMeters ?? NaN);
        return {
          ok: false,
          distanceMeters: Number.isFinite(meters) ? Math.round(meters) : null,
          errorCode: code,
        };
      }
      this.logger.warn(`No se pudo cotizar el envío con la plataforma (${code}).`);
      throw unavailable();
    }

    const baseAmount = amountFrom(quote.baseFee);
    const surchargeAmount = amountFrom(quote.rainSurcharge);
    if (baseAmount === null || baseAmount <= 0 || surchargeAmount === null) {
      this.logger.warn('La plataforma respondió una cotización sin montos válidos.');
      throw unavailable();
    }
    return { ok: true, distanceMeters: quote.distanceMeters, baseAmount, surchargeAmount };
  }
}

function amountFrom(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function unavailable(): DomainException {
  return new DomainException(
    'delivery_platform_unavailable',
    HttpStatus.SERVICE_UNAVAILABLE,
    'No se pudo cotizar el envío con la plataforma de reparto. Inténtalo de nuevo en un momento.',
  );
}
