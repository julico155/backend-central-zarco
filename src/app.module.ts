import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import configuration from './config/configuration';
import { DatabaseModule } from './database/database.module';
import { CommonModule } from './common/common.module';
import { GatewayClientModule } from './gateway-client/gateway-client.module';
import { NotificationsOutModule } from './notifications-out/notifications-out.module';
import { CategoriesModule } from './categories/categories.module';
import { ProductsModule } from './products/products.module';
import { ExtrasModule } from './extras/extras.module';
import { CustomersModule } from './customers/customers.module';
import { PromotionsModule } from './promotions/promotions.module';
import { OperationalSettingsModule } from './operational-settings/operational-settings.module';
import { OrdersModule } from './orders/orders.module';
import { DeliveryModule } from './delivery/delivery.module';
import { PaymentAttemptsModule } from './payment-attempts/payment-attempts.module';
import { PaymentProofsModule } from './payment-proofs/payment-proofs.module';
import { LateOrderRequestsModule } from './late-order-requests/late-order-requests.module';
import { AuthModule } from './auth/auth.module';
import { CashRegisterModule } from './cash-register/cash-register.module';
import { ReportsModule } from './reports/reports.module';
import { DeliveryDriversModule } from './delivery-drivers/delivery-drivers.module';
import { AgentLocationsModule } from './agent-locations/agent-locations.module';
import { OrderReplacementModule } from './order-replacement/order-replacement.module';
import { OrderQueueModule } from './order-queue/order-queue.module';
import { MessagingUsageModule } from './messaging-usage/messaging-usage.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    ScheduleModule.forRoot(),
    DatabaseModule,
    CommonModule,
    GatewayClientModule,
    NotificationsOutModule,
    CategoriesModule,
    ProductsModule,
    ExtrasModule,
    CustomersModule,
    PromotionsModule,
    OperationalSettingsModule,
    OrdersModule,
    DeliveryModule,
    PaymentAttemptsModule,
    PaymentProofsModule,
    LateOrderRequestsModule,
    AuthModule,
    CashRegisterModule,
    ReportsModule,
    DeliveryDriversModule,
    AgentLocationsModule,
    OrderReplacementModule,
    OrderQueueModule,
    MessagingUsageModule,
  ],
})
export class AppModule {}
