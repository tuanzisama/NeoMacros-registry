import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL, pingDb } from '../../db/index';

interface HealthOkResponse {
  status: 'ok';
  db: true;
  uptimeSeconds: number;
}

interface HealthDegradedResponse {
  status: 'degraded';
  db: false;
}

/** GET /health — liveness probe with DB ping (docs/registry-design.md §7.1 / §12). */
@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get()
  async check(): Promise<HealthOkResponse> {
    const ok = await pingDb(this.pool);
    if (!ok) {
      throw new ServiceUnavailableException({
        status: 'degraded',
        db: false,
      } satisfies HealthDegradedResponse);
    }
    return { status: 'ok', db: true, uptimeSeconds: Math.floor(process.uptime()) };
  }
}
