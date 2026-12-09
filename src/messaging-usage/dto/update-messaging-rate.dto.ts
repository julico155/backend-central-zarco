import { IsNumber, IsOptional, Max, Min } from 'class-validator';

export class UpdateMessagingRateDto {
  /** USD por mensaje cobrable. El tope evita guardar 11,3 queriendo escribir 0,0113. */
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  @Max(1)
  rateUsd!: number;

  /** Bs que cuesta cada USD. Sin él, el monto se muestra solo en dólares. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(1)
  @Max(1000)
  usdToBob?: number | null;
}
