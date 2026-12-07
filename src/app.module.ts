import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import appConfig from './config/configuration';
import { DbModule } from './db/db.module';
import { AdminModule } from './modules/admin/admin.module';
import { AuthModule } from './modules/auth/auth.module';
import { PackagesModule } from './modules/packages/packages.module';
import { RegistryModule } from './modules/registry/registry.module';
import { SearchModule } from './modules/search/search.module';
import { StorageModule } from './modules/storage/storage.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [appConfig], cache: true }),
    DbModule,
    AuthModule,
    RegistryModule,
    StorageModule,
    PackagesModule,
    SearchModule,
    AdminModule,
  ],
})
export class AppModule {}
