import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { RegistryInfoController } from './registry-info.controller';

/**
 * RG-0-3 fills this module:
 *  - GET /health             — liveness + DB ping
 *  - GET /-/v1/registry-info — capability/limit probe (§7.1)
 * See plan/reports/RG-P0-db.md.
 *
 * PG_POOL / DB come from the global DbModule (AppModule import), so no
 * explicit import is needed here.
 */
@Module({
  controllers: [HealthController, RegistryInfoController],
})
export class RegistryModule {}
