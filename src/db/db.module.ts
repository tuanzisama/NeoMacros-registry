import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Pool } from 'pg';
import { createDb, createPool, DB, PG_POOL } from './index';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): Pool =>
        createPool(cfg.getOrThrow<string>('databaseUrl')),
    },
    {
      provide: DB,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => createDb(pool),
    },
  ],
  exports: [DB, PG_POOL],
})
export class DbModule {}
