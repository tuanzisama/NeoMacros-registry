import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from '../auth/auth.module';
import { PackagesModule } from '../packages/packages.module';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

/**
 * R-P3 (RG-3-1) discovery module (§7.1): /-/v1/search (pg_trgm + downloads
 * weight, four sorts), /users/:u/packages, /-/v1/me/packages and the
 * /-/v1/downloads/point/last-week/:id total. See plan/reports/RG-P3.md.
 *
 * BearerAuthService comes from PackagesModule (exported); AUTH flows through
 * AuthModule. The named 'search' throttler (60/min/IP, §8.1) is module-
 * scoped: only the /-/v1/search route is guarded in this injector, so it
 * never shares a bucket with the login/report throttlers.
 */
@Module({
  imports: [
    AuthModule,
    PackagesModule,
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'search', ttl: 60_000, limit: 60 }],
    }),
  ],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
