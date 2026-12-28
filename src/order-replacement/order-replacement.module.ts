import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { OperationalSettingsModule } from '../operational-settings/operational-settings.module';
import { CashRegisterModule } from '../cash-register/cash-register.module';
import { OrdersModule } from '../orders/orders.module';
import { BankQrModule } from '../bank-qr/bank-qr.module';
import { DeliveryNoticesModule } from '../delivery-notices/delivery-notices.module';
import { OrderReplacementController } from './order-replacement.controller';
import { OrderReplacementService } from './order-replacement.service';

@Module({
  imports: [CommonModule, OperationalSettingsModule, CashRegisterModule, OrdersModule, BankQrModule, DeliveryNoticesModule],
  controllers: [OrderReplacementController],
  providers: [OrderReplacementService],
})
export class OrderReplacementModule {}
