/**
 * SearchController — R-P3 (RG-3-1) discovery routes (§7.1):
 *   GET /-/v1/search                        anonymous, 60/min/IP (§8.1)
 *   GET /users/:username/packages           anonymous author page (public only)
 *   GET /-/v1/me/packages                   Bearer, own packages (private in)
 *   GET /-/v1/downloads/point/last-week/:id anonymous 7-day download total
 *
 * The named 'search' throttler (60/min/IP, §8.1) is module-scoped to
 * SearchModule's injector — ContractRateLimitGuard answers 429 with the
 * registry error contract.
 */
import {
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { BearerAuthService } from '../packages/bearer';
import { ContractRateLimitGuard } from '../auth/rate-limit.guard';
import {
  SearchService,
  type DownloadsPoint,
  type MePackage,
  type SearchQueryParams,
} from './search.service';

@Controller()
export class SearchController {
  constructor(
    @Inject(SearchService) private readonly searchService: SearchService,
    @Inject(BearerAuthService) private readonly bearer: BearerAuthService,
  ) {}

  /** §7.5: search responses cache for 30s, no ETag. */
  @Get('/-/v1/search')
  @UseGuards(ContractRateLimitGuard)
  async search(@Query() query: SearchQueryParams, @Res() res: Response): Promise<void> {
    const page = await this.searchService.search(query);
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json(page);
  }

  @Get('/users/:username/packages')
  async userPackages(
    @Param('username') username: string,
    @Res() res: Response,
  ): Promise<void> {
    const page = await this.searchService.userPackages(username);
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json(page);
  }

  @Get('/-/v1/me/packages')
  @ApiBearerAuth('bearer')
  async myPackages(@Req() req: Request): Promise<MePackage[]> {
    // Bearer required (§7.1): 401 unauthorized when missing/invalid/revoked.
    const user = await this.bearer.requireUser(req.headers.authorization);
    return await this.searchService.myPackages(user);
  }

  @Get('/-/v1/downloads/point/last-week/:id')
  async downloadsPoint(
    @Param('id') packageId: string,
    @Res() res: Response,
  ): Promise<void> {
    const point: DownloadsPoint = await this.searchService.downloadsPointLastWeek(packageId);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json(point);
  }
}
