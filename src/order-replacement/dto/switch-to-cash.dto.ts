import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class SwitchToCashDto {
  @IsString()
  @MinLength(6)
  @MaxLength(32)
  customerPhone!: string;

  @IsUUID()
  orderId!: string;
}
