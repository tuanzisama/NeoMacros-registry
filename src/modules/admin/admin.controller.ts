/**
 * AdminController — R-P3 (RG-3-3, §7.1 "/admin/* Bearer + admin").
 *
 * Every route is class-guarded by RequireAdminGuard (auth module, RG-1-4):
 *   401 unauthorized — missing/unknown bearer key
 *   403 banned       — key owner banned
 *   403 forbidden    — valid key, role !== admin
 * The guard does not attach the user to the request, so mutating handlers
 * re-resolve the acting admin via BearerAuthService for the audit actor.
 *
 * Routes:
 *   GET    /admin                                   protected HTML console
 *   GET    /admin/users?limit&offset                user list
 *   POST   /admin/users/:id/ban   {banned:boolean}  封禁/解封 (audit: ban)
 *   GET    /admin/reports?status&limit&offset       report list
 *   POST   /admin/reports/:id/disposition {status}  处置 (audit: report_disposition)
 *   GET    /admin/audit?limit                       audit tail
 *   DELETE /admin/packages/:id/versions/:version    strong delete — no 72h
 *          window, same depended_on protection (audit: unpublish admin=true)
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { BearerAuthService } from '../packages/bearer';
import { RequireAdminGuard } from '../auth/require-admin.guard';
import { GovernanceService, type UnpublishResult } from '../packages/governance.service';
import {
  AdminService,
  type AdminReportPage,
  type AdminUserPage,
  type AdminAuditEntry,
} from './admin.service';
import { adminConsoleHtml } from './admin-page';

@ApiBearerAuth('bearer')
@Controller('admin')
@UseGuards(RequireAdminGuard)
export class AdminController {
  constructor(
    @Inject(AdminService) private readonly admin: AdminService,
    @Inject(GovernanceService) private readonly governance: GovernanceService,
    @Inject(BearerAuthService) private readonly bearer: BearerAuthService,
  ) {}

  /** Protected minimal management console (B-R12). */
  @Get()
  console(@Res() res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(adminConsoleHtml());
  }

  @Get('users')
  async users(
    @Query('limit') limit: unknown,
    @Query('offset') offset: unknown,
  ): Promise<AdminUserPage> {
    return await this.admin.listUsers(limit, offset);
  }

  @Post('users/:id/ban')
  @HttpCode(HttpStatus.OK) // mutation, not a resource creation
  async ban(
    @Req() req: Request,
    @Param('id') userId: string,
    @Body() body: unknown,
  ): Promise<AdminUserPage['users'][number]> {
    const admin = await this.bearer.requireUser(req.headers.authorization);
    const banned = (body as { banned?: unknown } | null)?.banned;
    return await this.admin.setBan(admin, userId, banned);
  }

  @Get('reports')
  async reports(
    @Query('status') status: unknown,
    @Query('limit') limit: unknown,
    @Query('offset') offset: unknown,
  ): Promise<AdminReportPage> {
    return await this.admin.listReports(status, limit, offset);
  }

  @Post('reports/:id/disposition')
  @HttpCode(HttpStatus.OK) // mutation, not a resource creation
  async disposition(
    @Req() req: Request,
    @Param('id') reportId: string,
    @Body() body: unknown,
  ): Promise<AdminReportPage['reports'][number]> {
    const admin = await this.bearer.requireUser(req.headers.authorization);
    const status = (body as { status?: unknown } | null)?.status;
    return await this.admin.setReportStatus(admin, reportId, status);
  }

  @Get('audit')
  async audit(@Query('limit') limit: unknown): Promise<{ entries: AdminAuditEntry[] }> {
    return await this.admin.listAudit(limit);
  }

  /** Strong delete (§8.4): no 72h window, depended_on still enforced. */
  @Delete('packages/:id/versions/:version')
  async strongDelete(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Param('version') version: string,
  ): Promise<UnpublishResult> {
    const admin = await this.bearer.requireUser(req.headers.authorization);
    return await this.governance.unpublish(admin, packageId, version, { adminBypass: true });
  }
}
