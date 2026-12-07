/**
 * DistTagsController — RG-2-3 (§7.1):
 *   GET /-/package/:id/dist-tags  anonymous; private packages owner-only (404)
 *   PUT /-/package/:id/dist-tags  owner Bearer; `latest` reserved
 */
import { Body, Controller, Get, Inject, Param, Put, Req } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { DB } from '../../db';
import { BearerAuthService } from './bearer';
import { DistTagsService, type DistTagsPutResult } from './dist-tags.service';
import { PackagesReadService } from './packages-read.service';

@Controller('-/package')
export class DistTagsController {
  constructor(
    @Inject(BearerAuthService) private readonly bearer: BearerAuthService,
    @Inject(PackagesReadService) private readonly readService: PackagesReadService,
    @Inject(DistTagsService) private readonly distTags: DistTagsService,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  @Get(':id/dist-tags')
  async getDistTags(@Req() req: Request, @Param('id') packageId: string): Promise<Record<string, string>> {
    const user = await this.bearer.optionalUser(req.headers.authorization);
    const pkg = await this.readService.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);
    return await this.readService.getDistTags(packageId);
  }

  @Put(':id/dist-tags')
  @ApiBearerAuth('bearer')
  async putDistTags(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Body() body: unknown,
  ): Promise<DistTagsPutResult> {
    // Owner Bearer (§7.1); 401 unauthorized on missing/invalid key.
    const user = await this.bearer.requireUser(req.headers.authorization);
    const pkg = await this.readService.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);
    const existing = await this.readService.getDistTags(packageId);
    const versions = await this.listVersions(packageId);
    return await this.distTags.putDistTags(user, packageId, body, existing, versions);
  }

  private async listVersions(packageId: string): Promise<Set<string>> {
    const db = this.db as Kysely<{ package_versions: { version: string; package_id: string } }>;
    const rows = await db
      .selectFrom('package_versions')
      .select('version')
      .where('package_id', '=', packageId)
      .execute();
    return new Set(rows.map((r) => r.version));
  }
}
