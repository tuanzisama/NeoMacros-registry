import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PackagesModule } from '../packages/packages.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

/**
 * R-P3 (RG-3-3) admin module (§8.4): /admin/* — users list/ban, reports
 * list/disposition, audit tail, strong version delete (no 72h window, same
 * depended_on guard via GovernanceService) and the minimal protected HTML
 * console. Every route carries RequireAdminGuard (auth module — the guard is
 * instantiated here, so AuthModule must be imported for the AUTH token;
 * per its header comment it is never registered as a provider).
 * GovernanceService/BearerAuthService come from PackagesModule (exported).
 * All actions land in audit_log.
 */
@Module({
  imports: [AuthModule, PackagesModule],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
