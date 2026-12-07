import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { AUTH, type AppAuth } from './modules/auth/auth';
import { mountBetterAuth } from './modules/auth/mount';
import { registerSwagger } from './modules/registry/swagger.setup';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  const cfg = app.get(ConfigService);

  const origins = cfg.get<string[]>('corsOrigins') ?? [];
  app.enableCors({ origin: origins.length > 0 ? origins : true, credentials: true });
  app.enableShutdownHooks();

  // [AUTH-MOUNT] RG-0-2 (better-auth spike): better-auth's node handler on
  // /api/auth, mounted before listen()/init() so it runs ahead of Nest's
  // parser middleware and the router (see src/modules/auth/mount.ts and
  // plan/reports/RG-P0-auth.md for the raw-body decision).
  mountBetterAuth(app, app.get<AppAuth>(AUTH));

  // [SWAGGER] RG-3-4 (§7.1): OpenAPI JSON + UI at GET /api-docs — the
  // authoritative machine-generated view of Registry Protocol v1 (the
  // human-readable spec is docs/protocol.md). Implementation lives in
  // src/modules/registry/swagger.setup.ts so test harnesses booting AppModule
  // directly serve the identical document.
  registerSwagger(app, cfg);

  await app.listen(cfg.getOrThrow<number>('port'));
}

void bootstrap();

