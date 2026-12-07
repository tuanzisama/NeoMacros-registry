import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import appConfig from './config/configuration';
import { DbModule } from './db/db.module';
import { AuthModule } from './modules/auth/auth.module';
import { RegistryModule } from './modules/registry/registry.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [appConfig], cache: true }),
    DbModule,
    AuthModule,
    RegistryModule,
  ],
})
export class AppModule {}
