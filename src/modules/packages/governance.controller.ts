/**
 * GovernanceController — R-P3 (RG-3-2/§8) routes on the packages module:
 *   POST   /-/package/:id/deprecate       owner Bearer (§8.3)
 *   DELETE /packages/:id/versions/:version  owner Bearer, 72h window (§8.2)
 *   POST   /-/v1/report                   anonymous, 5/day/IP (§8.4)
 *
 * The admin strong-delete (RG-3-3) lives in the admin module but reuses
 * GovernanceService.unpublish with adminBypass — same depended_on guard.
 */
import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import { BearerAuthService } from './bearer';
import {
  GovernanceService,
  type DeprecateResult,
  type ReportResult,
  type UnpublishResult,
} from './governance.service';
import { ContractRateLimitGuard } from '../auth/rate-limit.guard';

@Controller()
export class GovernanceController {
  constructor(
    @Inject(BearerAuthService) private readonly bearer: BearerAuthService,
    @Inject(GovernanceService) private readonly governance: GovernanceService,
  ) {}

  /** §8.3: deprecate (or un-deprecate with message null) specific versions. */
  @Post('/-/package/:id/deprecate')
  @HttpCode(HttpStatus.OK) // mutation, not a resource creation
  @ApiBearerAuth('bearer')
  async deprecate(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Body() body: unknown,
  ): Promise<DeprecateResult> {
    const user = await this.bearer.requireUser(req.headers.authorization);
    return await this.governance.deprecate(user, packageId, body);
  }

  /** §8.2: owner unpublish — 72h window, depended_on, tombstone on last. */
  @Delete('/packages/:id/versions/:version')
  @ApiBearerAuth('bearer')
  async unpublish(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Param('version') version: string,
  ): Promise<UnpublishResult> {
    const user = await this.bearer.requireUser(req.headers.authorization);
    return await this.governance.unpublish(user, packageId, version);
  }

  /**
   * §8.4: anonymous abuse report. Rate limited at 5/day/IP via the packages
   * module's named 'report' throttler (ContractRateLimitGuard → 429 contract
   * body). Guard runs before the handler, so malformed bodies also count.
   */
  @Post('/-/v1/report')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(ContractRateLimitGuard)
  async report(@Body() body: unknown): Promise<ReportResult> {
    return await this.governance.report(body);
  }
}
