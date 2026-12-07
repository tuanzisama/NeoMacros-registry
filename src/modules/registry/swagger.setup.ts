/**
 * RG-3-4 — Swagger/OpenAPI registration (§7.1 GET /api-docs).
 *
 * Extracted from main.ts so test harnesses that boot AppModule directly
 * (createNestApplication) can serve the same document as production —
 * main.ts calls this before listen(); main.ts only appends this call.
 *
 * `bearer` is the scheme id referenced by @ApiBearerAuth('bearer') on the
 * data-plane endpoints (publish / dist-tags / deprecate / unpublish /
 * me/packages / admin).
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function registerSwagger(app: INestApplication, cfg: ConfigService): void {
  const config = new DocumentBuilder()
    .setTitle(cfg.get<string>('registryName') ?? 'NeoMacros Registry')
    .setDescription(
      'NeoMacros package registry — Registry Protocol v1. ' +
        'Human-readable spec: docs/protocol.md (this document is generated from the implementation).',
    )
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description: 'neom_… data-plane API key (/-/v1/login or /api/auth/api-key/create)',
      },
      'bearer',
    )
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api-docs', app, document, {
    customSiteTitle: 'NeoMacros Registry API',
    swaggerOptions: { persistAuthorization: true, tryItOutEnabled: true },
  });
}
