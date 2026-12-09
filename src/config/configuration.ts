export interface ServiceAuthConfig {
  /** api_client name -> bearer token */
  tokens: Record<string, string>;
}

import { normalizePhone } from '../customers/normalize-phone';

export interface AppConfig {
  port: number;
  databaseUrl: string;
  /** Orígenes permitidos por CORS. Vacío = ninguno (el backend queda solo para clientes que no son navegadores). */
  corsOrigins: string[];
  serviceAuth: ServiceAuthConfig;
  gateway: {
    baseUrl: string;
    authToken: string;
  };
  /** Tarifas para pasar el contador de mensajes de Meta a dinero. `null` = sin configurar, no se muestra monto. */
  messagingBilling: {
    /** USD por mensaje de servicio, utilidad o autenticación. */
    rateUsd: number | null;
    /** USD por mensaje de marketing. */
    marketingRateUsd: number | null;
    /** Bs que cuesta cada USD al pagar la factura de Meta. */
    usdToBob: number | null;
  };
  jwt: {
    secret: string;
    expiresIn: string;
  };
  mapbox: {
    /** Vacío = sin credenciales todavía, DeliveryModule usa haversine (línea recta). */
    accessToken: string;
  };
  s3: {
    /** Vacío (sin bucket) = sin credenciales todavía, PaymentProofsModule usa disco local. */
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** Solo para proveedores S3-compatibles que no son AWS (Cloudflare R2, MinIO, etc.). Vacío = AWS S3. */
    endpoint: string;
  };
  baneco: {
    baseUrl: string;
    username: string;
    password: string;
    aesKey: string;
    account: string;
  };
  /**
   * 'manual' = mientras el banco no habilite producción: el POS nunca le
   * pide un QR real a Baneco, el cajero confirma el cobro a ojo (con SU
   * propio QR fuera del sistema) vía `confirm-presencial`. Solo afecta
   * channel='pos' — WhatsApp sigue con el QR real de Baneco. Interruptor
   * por variable de entorno (no una rama aparte) para no arrastrar un merge
   * divergente: cuando el banco dé el ok, se saca la variable y listo.
   */
  posQrMode: 'bank' | 'manual';
  /** Minutos tras los que un pedido sin pagar se cancela solo (WhatsApp y POS). */
  unpaidOrderTtlMinutes: number;
  /** Radio (m) alrededor del local dentro del cual un repartidor puede aceptar un pedido de delivery. */
  deliveryAcceptRadiusMeters: number;
  /** Radio (m) entre dos pedidos "disponibles" para reportarlos como cercanos entre sí (nunca se expone su lat/lng cruda antes de aceptar). */
  deliveryNearbyRadiusMeters: number;
  /**
   * Teléfonos (normalizados) que saltan el gate de horario SOLO para
   * channel='web' — para probar el checkout fuera de horario sin abrir al
   * público. Vacío por defecto (no seteada en Railway) = cero cambio de
   * comportamiento. No es un flag que mande el cliente: se resuelve contra
   * el teléfono real del customerId ya existente, server-side.
   * NUNCA cambia business_opens_hour/closesHour ni el gate de caja abierta
   * para pago (solo la creación del pedido).
   */
  aiTestPhones: string[];
  delivery: {
    /** `internal` = repartidores propios + grupo de Telegram (comportamiento original). `smarky` = plataforma central de reparto. */
    provider: 'internal' | 'smarky';
    smarky: {
      baseUrl: string;
      apiKey: string;
      webhookSecret: string;
      /**
       * Transición: con `smarky`, los pedidos siguen llegando también al grupo de Telegram y a la app de
       * repartidores propios mientras la plataforma no tenga moto asignada. `false` = solo plataforma.
       */
      notifyOwnDrivers: boolean;
      /**
       * Código de entrega de 4 dígitos (NO el pin de ubicación). Default `false`: no se pide código a
       * ningún pedido (se manda `requireDeliveryCode:false`). `true` = comportamiento anterior.
       */
      requireDeliveryCode: boolean;
    };
  };
}

function parseServiceAuthTokens(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const entries = raw
    .split(',')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const [apiClient, token] = pair.split(':');
      return [apiClient?.trim(), token?.trim()] as [string, string];
    })
    .filter(([apiClient, token]) => Boolean(apiClient) && Boolean(token));
  return Object.fromEntries(entries);
}

function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function parseAiTestPhones(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((phone) => phone.trim())
    .filter(Boolean)
    .map((phone) => normalizePhone(phone, { assumeInternational: true }));
}

function positiveNumber(raw: string | undefined): number | null {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function requiredEnv(name: 'DATABASE_URL' | 'JWT_SECRET'): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export default (): AppConfig => ({
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: requiredEnv('DATABASE_URL'),
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  serviceAuth: {
    tokens: parseServiceAuthTokens(process.env.SERVICE_AUTH_TOKENS),
  },
  gateway: {
    baseUrl: process.env.GATEWAY_BASE_URL ?? '',
    authToken: process.env.GATEWAY_AUTH_TOKEN ?? '',
  },
  messagingBilling: {
    rateUsd: positiveNumber(process.env.MESSAGING_RATE_USD),
    marketingRateUsd: positiveNumber(process.env.MESSAGING_RATE_MARKETING_USD),
    usdToBob: positiveNumber(process.env.MESSAGING_USD_TO_BOB),
  },
  jwt: {
    secret: requiredEnv('JWT_SECRET'),
    expiresIn: process.env.JWT_EXPIRES_IN ?? '8h',
  },
  mapbox: {
    accessToken: process.env.MAPBOX_ACCESS_TOKEN ?? '',
  },
  s3: {
    bucket: process.env.PAYMENT_PROOFS_S3_BUCKET ?? '',
    region: process.env.PAYMENT_PROOFS_S3_REGION ?? 'auto',
    accessKeyId: process.env.PAYMENT_PROOFS_S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.PAYMENT_PROOFS_S3_SECRET_ACCESS_KEY ?? '',
    endpoint: process.env.PAYMENT_PROOFS_S3_ENDPOINT ?? '',
  },
  baneco: {
    // Sin "/" final: el cliente arma `${baseUrl}/api/...` y una barra de más da 404 en el gateway del banco.
    baseUrl: (process.env.BANECO_BASE_URL ?? '').replace(/\/+$/, ''),
    username: process.env.BANECO_USERNAME ?? '',
    password: process.env.BANECO_PASSWORD ?? '',
    aesKey: process.env.BANECO_AES_KEY ?? '',
    account: process.env.BANECO_ACCOUNT ?? '',
  },
  posQrMode: process.env.POS_QR_MODE === 'manual' ? 'manual' : 'bank',
  deliveryAcceptRadiusMeters:
    Number(process.env.DELIVERY_ACCEPT_RADIUS_METERS) > 0 ? Number(process.env.DELIVERY_ACCEPT_RADIUS_METERS) : 150,
  deliveryNearbyRadiusMeters:
    Number(process.env.DELIVERY_NEARBY_RADIUS_METERS) > 0 ? Number(process.env.DELIVERY_NEARBY_RADIUS_METERS) : 500,
  unpaidOrderTtlMinutes:
    Number(process.env.UNPAID_ORDER_TTL_MINUTES) > 0 ? Number(process.env.UNPAID_ORDER_TTL_MINUTES) : 20,
  aiTestPhones: parseAiTestPhones(process.env.AI_TEST_PHONES),
  delivery: {
    provider: process.env.DELIVERY_PROVIDER?.trim().toLowerCase() === 'smarky' ? 'smarky' : 'internal',
    smarky: {
      baseUrl: (process.env.SMARKY_BASE_URL ?? '').trim().replace(/\/+$/, ''),
      apiKey: process.env.SMARKY_API_KEY ?? '',
      webhookSecret: process.env.SMARKY_WEBHOOK_SECRET ?? '',
      notifyOwnDrivers: process.env.SMARKY_NOTIFY_OWN_DRIVERS?.trim().toLowerCase() !== 'false',
      requireDeliveryCode: process.env.SMARKY_REQUIRE_DELIVERY_CODE?.trim().toLowerCase() === 'true',
    },
  },
});
