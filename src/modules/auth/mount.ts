import type { NestExpressApplication } from '@nestjs/platform-express';
import { toNodeHandler } from 'better-auth/node';
import type { AppAuth } from './auth';

/**
 * Mount better-auth's node handler at /api/auth (design §7: better-auth owns
 * /api/auth/*). Call it after createNestApplication()/NestFactory.create and
 * BEFORE listen()/init(): Nest 12 registers app.use() middleware immediately
 * while init() adds the JSON parser and the router afterwards, so the handler
 * keeps first access to the raw request stream. better-call's node adapter
 * also re-serializes an already-parsed req.body if the stream was consumed
 * (see plan/reports/RG-P0-auth.md for the raw-body decision).
 */
export function mountBetterAuth(app: NestExpressApplication, auth: AppAuth): void {
  app.use('/api/auth', toNodeHandler(auth));
}
