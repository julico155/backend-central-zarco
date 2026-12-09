import { ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { currentBillingMonth, MessagingUsageService } from './messaging-usage.service';

const counts = {
  month: '2026-12',
  delivered: 1500,
  billable: 500,
  billableMarketing: 0,
  free: 1000,
  unknown: 0,
  countingSince: '2026-12-01T04:00:00.000Z',
};

function build(
  billing: { rateUsd: number | null; marketingRateUsd: number | null; usdToBob: number | null },
  usage: Partial<typeof counts> = {},
  saved: { rateUsd: number; usdToBob: number | null } | null = null,
) {
  const gateway = { getMessagingUsage: jest.fn().mockResolvedValue({ ...counts, ...usage }) };
  const config = { get: jest.fn().mockReturnValue(billing) };
  const rates = { findFor: jest.fn().mockResolvedValue(saved), save: jest.fn().mockResolvedValue(undefined) };
  const service = new MessagingUsageService(gateway as never, config as never, rates as never);
  return { gateway, rates, service };
}

const noRate = { rateUsd: null, marketingRateUsd: null, usdToBob: null };

describe('MessagingUsageService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('calcula el monto al costo en USD y en Bs', async () => {
    const { service } = build({ rateUsd: 0.0011, marketingRateUsd: null, usdToBob: 10 });
    await expect(service.getUsage('ana')).resolves.toMatchObject({
      billable: 500,
      amountUsd: 0.55,
      amountBob: 5.5,
      rateUsd: 0.0011,
    });
  });

  it('no vuelve a restar los gratis: cobra solo lo que Meta marcó como cobrable', async () => {
    // Noviembre 2026 real: 5.125 entregados, de los que Meta cobra 2.625.
    const { service } = build(
      { rateUsd: 0.0105, marketingRateUsd: null, usdToBob: null },
      { delivered: 5125, billable: 2625, free: 1004, unknown: 1496 },
    );
    await expect(service.getUsage('ana')).resolves.toMatchObject({ amountUsd: 27.5625 });
  });

  it('el precio guardado desde el POS manda sobre el del servidor, buscado por el mes consultado', async () => {
    const { service, rates } = build(
      { rateUsd: 0.0105, marketingRateUsd: null, usdToBob: 7 },
      { month: '2026-11' },
      { rateUsd: 0.0113, usdToBob: null },
    );
    await expect(service.getUsage('ana', '2026-11')).resolves.toMatchObject({
      rateUsd: 0.0113,
      amountUsd: 5.65,
      usdToBob: 7,
      amountBob: 39.55,
    });
    expect(rates.findFor).toHaveBeenCalledWith('2026-11');
  });

  it('si no se puede leer el precio guardado usa el del servidor', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, rates } = build({ rateUsd: 0.001, marketingRateUsd: null, usdToBob: null });
    rates.findFor.mockRejectedValue(new Error('relation does not exist'));
    await expect(service.getUsage('ana')).resolves.toMatchObject({ rateUsd: 0.001, amountUsd: 0.5 });
  });

  it('solo el usuario admin puede cambiar el precio, y rige desde este mes', async () => {
    const { service, rates } = build(noRate);

    await expect(service.updateRate('dueno', { rateUsd: 0.000001, usdToBob: null })).rejects.toThrow(
      ForbiddenException,
    );
    expect(rates.save).not.toHaveBeenCalled();
    await expect(service.getUsage('dueno')).resolves.toMatchObject({ canEditRate: false });

    await expect(service.updateRate('admin', { rateUsd: 0.0113, usdToBob: 10 })).resolves.toMatchObject({
      canEditRate: true,
    });
    expect(rates.save).toHaveBeenCalledWith(currentBillingMonth(), { rateUsd: 0.0113, usdToBob: 10 }, 'admin');
  });

  it('cobra marketing con su propia tarifa', async () => {
    const { service } = build({ rateUsd: 0.001, marketingRateUsd: 0.07, usdToBob: null }, { billableMarketing: 10 });
    await expect(service.getUsage('ana')).resolves.toMatchObject({ amountUsd: 1.19, amountBob: null });
  });

  it('sin tarifa (o sin la de marketing cuando hace falta) no muestra monto', async () => {
    const sinTarifa = build({ rateUsd: null, marketingRateUsd: null, usdToBob: 10 });
    await expect(sinTarifa.service.getUsage('ana')).resolves.toMatchObject({ amountUsd: null, amountBob: null });

    const sinMarketing = build({ rateUsd: 0.001, marketingRateUsd: null, usdToBob: 10 }, { billableMarketing: 1 });
    await expect(sinMarketing.service.getUsage('ana')).resolves.toMatchObject({ amountUsd: null });
  });

  it('consulta al agente una sola vez dentro de la ventana de caché', async () => {
    const { service, gateway } = build(noRate);
    await Promise.all([service.getUsage('ana'), service.getUsage('ana')]);
    await service.getUsage('ana');
    expect(gateway.getMessagingUsage).toHaveBeenCalledTimes(1);
  });

  it('si el agente no responde devuelve 503 y no cachea el fallo', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, gateway } = build(noRate);
    gateway.getMessagingUsage.mockRejectedValueOnce(new Error('caído'));

    await expect(service.getUsage('ana')).rejects.toThrow(ServiceUnavailableException);
    await expect(service.getUsage('ana')).resolves.toMatchObject({ billable: 500 });
    expect(gateway.getMessagingUsage).toHaveBeenCalledTimes(2);
  });
});
