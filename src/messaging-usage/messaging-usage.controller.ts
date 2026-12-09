import { BadRequestException, Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentStaffUser } from '../auth/current-staff-user.decorator';
import { JwtPayload } from '../auth/auth.service';
import { UpdateMessagingRateDto } from './dto/update-messaging-rate.dto';
import { MessagingUsageService } from './messaging-usage.service';

@Controller('messaging-usage')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MessagingUsageController {
  constructor(private readonly usage: MessagingUsageService) {}

  /** Mensajes de WhatsApp del mes que Meta cobra. Sin `month` = mes en curso (hora de Bolivia). */
  @Get()
  @Roles('admin', 'cashier')
  @ApiQuery({ name: 'month', required: false, type: String, example: '2026-12' })
  getUsage(@CurrentStaffUser() staffUser: JwtPayload, @Query('month') month?: string) {
    if (month !== undefined && !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new BadRequestException('month_invalid');
    }
    return this.usage.getUsage(staffUser.username, month);
  }

  /** Cambia el precio desde el mes en curso. Además del rol, exige ser el usuario `admin`. */
  @Put('rate')
  @Roles('admin')
  updateRate(@Body() dto: UpdateMessagingRateDto, @CurrentStaffUser() staffUser: JwtPayload) {
    return this.usage.updateRate(staffUser.username, { rateUsd: dto.rateUsd, usdToBob: dto.usdToBob ?? null });
  }
}
