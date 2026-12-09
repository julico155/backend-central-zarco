import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import { GatewayClientService, MessagingUsageCounts } from '../gateway-client/gateway-client.service';
import { MessagingRate, MessagingRatesRepository } from './messaging-rates.repository';

/** Varias pantallas de mostrador consultando a la vez cuestan una sola consulta al agente. */
const CACHE_TTL_MS = 30_000;

/**
 * El único usuario del POS que cambia el precio. Es el usuario, no el rol: otras
 * cuentas admin que se creen (por ejemplo la del dueño, que es quien paga) no pueden.
 */
const RATE_EDITOR_USERNAME = 'admin';

export interface MessagingUsageResponse extends MessagingUsageCounts {
  /** `null` mientras no esté configurada la tarifa: nunca se muestra un monto inventado. */
  amountUsd: number | null;
  amountBob: number | null;
  /** Tarifas aplicadas, para que el mostrador muestre de dónde sale el monto. */
  rateUsd: number | null;
  marketingRateUsd: number | null;
  usdToBob: number | null;
  /** Si quien consulta puede cambiar el precio. */
  canEditRate: boolean;
}

/** El precio se aplica por mes de Bolivia, igual que el conteo del agente. */
export function currentBillingMonth(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit' })
    .format(now)
    .slice(0, 7);
}

@Injectable()
export class MessagingUsageService {
  private readonly logger = new Logger(MessagingUsageService.name);
  private readonly cache = new Map<string, { expiresAt: number; counts: Promise<MessagingUsageCounts> }>();

  constructor(
    private readonly gateway: GatewayClientService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly rates: MessagingRatesRepository,
  ) {}

  async getUsage(username: string, month?: string): Promise<MessagingUsageResponse> {
    const counts = await this.counts(month).catch((error: Error) => {
      this.logger.warn(`No se pudo leer el contador de mensajes: ${error.message}`);
      throw new ServiceUnavailableException('messaging_usage_unavailable');
    });
    const { marketingRateUsd } = this.config.get('messagingBilling', { infer: true });
    const { rateUsd, usdToBob } = await this.rateFor(counts.month);
    return {
      ...counts,
      ...amounts(counts, rateUsd, marketingRateUsd, usdToBob),
      rateUsd,
      marketingRateUsd,
      usdToBob,
      canEditRate: this.canEdit(username),
    };
  }

  /** Rige desde el mes en curso; los meses anteriores conservan su precio. */
  async updateRate(username: string, rate: MessagingRate): Promise<MessagingUsageResponse> {
    // No basta con el rol admin.
    if (!this.canEdit(username)) throw new ForbiddenException('messaging_rate_forbidden');
    await this.rates.save(currentBillingMonth(), rate, username);
    return this.getUsage(username);
  }

  private canEdit(username: string): boolean {
    return username === RATE_EDITOR_USERNAME;
  }

  /** Lo fijado desde el POS manda; las variables del servidor son el valor de partida. */
  private async rateFor(month: string): Promise<{ rateUsd: number | null; usdToBob: number | null }> {
    const base = this.config.get('messagingBilling', { infer: true });
    const saved = await this.rates.findFor(month).catch((error: Error) => {
      this.logger.warn(`No se pudo leer el precio por mensaje: ${error.message}`);
      return null;
    });
    return {
      rateUsd: saved?.rateUsd ?? base.rateUsd,
      usdToBob: saved?.usdToBob ?? base.usdToBob,
    };
  }

  private counts(month: string | undefined): Promise<MessagingUsageCounts> {
    const key = month ?? 'current';
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.counts;

    const counts = this.gateway.getMessagingUsage(month);
    this.cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, counts });
    // Un fallo no se queda cacheado.
    counts.catch(() => this.cache.delete(key));
    return counts;
  }
}

/** Al costo: cantidad cobrable por la tarifa de Meta, sin margen. */
function amounts(
  counts: MessagingUsageCounts,
  rateUsd: number | null,
  marketingRateUsd: number | null,
  usdToBob: number | null,
): Pick<MessagingUsageResponse, 'amountUsd' | 'amountBob'> {
  if (rateUsd === null || (counts.billableMarketing > 0 && marketingRateUsd === null)) {
    return { amountUsd: null, amountBob: null };
  }
  const standard = counts.billable - counts.billableMarketing;
  const usd = standard * rateUsd + counts.billableMarketing * (marketingRateUsd ?? 0);
  return {
    amountUsd: round(usd, 4),
    amountBob: usdToBob === null ? null : round(usd * usdToBob, 2),
  };
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}
