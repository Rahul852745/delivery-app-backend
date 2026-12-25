import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AdminAuthController, AdminGuard } from './admin-auth.js';
import { AdminOrdersController } from './admin-orders.js';
import { AdminShopController } from './admin-shop.js';
import { AuthController, AuthGuard } from './auth.js';
import { CatalogController } from './catalog.js';
import { config } from './config.js';
import { Db } from './db.js';
import { Orders, OrdersController } from './orders.js';
import { RiderAuthController, RiderController, RiderGuard } from './rider.js';
import { AdminPickersController, PickerGuard, StoreAuthController, StoreController } from './store.js';
import { Places, PlacesController } from './places.js';

@Module({
  controllers: [AuthController, CatalogController, PlacesController, OrdersController, AdminAuthController, AdminOrdersController, AdminShopController, RiderAuthController, RiderController, StoreAuthController, StoreController, AdminPickersController],
  providers: [Db, AuthGuard, AdminGuard, RiderGuard, PickerGuard, Places, Orders],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn'] });
  // Phones do not send an Origin; this is only for trying the app in a browser during development.
  if (config.demo) app.enableCors({ origin: /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/ });
  app.enableShutdownHooks();
  return app;
}
