import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GatewayClientModule } from '../gateway-client/gateway-client.module';
import { MessagingRatesRepository } from './messaging-rates.repository';
import { MessagingUsageController } from './messaging-usage.controller';
import { MessagingUsageService } from './messaging-usage.service';

@Module({
  imports: [AuthModule, GatewayClientModule],
  controllers: [MessagingUsageController],
  providers: [MessagingUsageService, MessagingRatesRepository],
})
export class MessagingUsageModule {}
