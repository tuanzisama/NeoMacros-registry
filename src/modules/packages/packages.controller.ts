/**
 * PackagesController — the §7.1 package endpoints (RG-2-1/2-2):
 *   PUT  /packages/:id                     publish (§7.3 ten-step pipeline)
 *   GET  /packages/:id                     packument (§7.2, ETag/304, §7.5)
 *   GET  /packages/:id/versions/:version   single version manifest
 *   GET  /packages/:id/-/:file             tarball stream (ETag=sha256,
 *                                            immutable, download accounting)
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Put,
  Req,
  Res,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Express, Request, Response } from 'express';
import { apiError } from '../../common/api-error';
import { tarballFileName } from '../../common/manifest-constants';
import { BearerAuthService } from './bearer';
import { ifNoneMatchSatisfied, sendConditionalJson, strongETag } from './conditional';
import { DownloadCounter } from './download-counter';
import { PackagesReadService } from './packages-read.service';
import { PublishService, type PublishResult } from './publish.service';
import { MulterErrorFilter } from './multer-error.filter';
import { StorageService } from '../storage/storage.service';
import { baseUrlOf } from './packument';

/**
 * Hard multer upload cap — the §8.1 limit (maxTarballMb) is enforced exactly
 * in pipeline step 6 with the configured value; this only protects memory
 * from runaway uploads. Decorator options are static (class-load time), so
 * the safety cap is a constant rather than config-dependent.
 */
const UPLOAD_SAFETY_CAP_BYTES = 64 * 1024 * 1024;
const MULTIPART_FIELD_SAFETY_CAP_BYTES = 1024 * 1024;

/** Non-file multipart fields (multer puts them on req.body as strings). */
interface PublishFields {
  manifest?: string;
  changelog?: string;
  visibility?: string;
}

@Controller('packages')
export class PackagesController {
  constructor(
    @Inject(BearerAuthService) private readonly bearer: BearerAuthService,
    @Inject(PublishService) private readonly publishService: PublishService,
    @Inject(PackagesReadService) private readonly readService: PackagesReadService,
    @Inject(DownloadCounter) private readonly counter: DownloadCounter,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  // ---- PUT /packages/:id — publish (§7.3) ---------------------------------

  @Put(':id')
  @ApiBearerAuth('bearer')
  @UseInterceptors(
    FileInterceptor('tarball', {
      limits: {
        fileSize: UPLOAD_SAFETY_CAP_BYTES,
        fieldSize: MULTIPART_FIELD_SAFETY_CAP_BYTES,
        fields: 10,
        files: 1,
      },
    }),
  )
  @UseFilters(MulterErrorFilter)
  @HttpCode(HttpStatus.CREATED)
  async publish(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Body() fields: PublishFields,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<PublishResult> {
    // Step 1: Bearer → user (401 unauthorized on failure).
    const user = await this.bearer.requireUser(req.headers.authorization);
    return await this.publishService.publish(
      user,
      {
        packageId,
        manifestText: fields?.manifest,
        tarball: file?.buffer,
        changelog: fields?.changelog,
        visibility: fields?.visibility,
      },
      baseUrlOf(req),
    );
  }

  // ---- GET /packages/:id — packument (§7.2) --------------------------------

  @Get(':id')
  async packument(@Req() req: Request, @Param('id') packageId: string, @Res() res: Response): Promise<void> {
    const user = await this.bearer.optionalUser(req.headers.authorization);
    const pkg = await this.readService.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);

    const packument = await this.readService.getPackument(pkg, baseUrlOf(req));
    // §7.5: ETag derived from updated_at; publish bumps updated_at → new ETag.
    sendConditionalJson(
      res,
      req.headers['if-none-match'],
      strongETag(`packument-${pkg.id}-${pkg.updated_at.getTime()}`),
      'public, max-age=60',
      pkg.visibility === 'public',
      packument,
    );
  }

  // ---- GET /packages/:id/versions/:version ---------------------------------

  @Get(':id/versions/:version')
  async version(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Param('version') version: string,
    @Res() res: Response,
  ): Promise<void> {
    const user = await this.bearer.optionalUser(req.headers.authorization);
    const pkg = await this.readService.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);

    const { object, row } = await this.readService.getVersionObject(pkg, version, baseUrlOf(req));
    sendConditionalJson(
      res,
      req.headers['if-none-match'],
      strongETag(row.sha256),
      'public, max-age=31536000, immutable',
      pkg.visibility === 'public',
      object,
    );
  }

  // ---- GET /packages/:id/-/:file — tarball (§6.2 proxy stream) --------------

  @Get(':id/-/:file')
  async tarball(
    @Req() req: Request,
    @Param('id') packageId: string,
    @Param('file') file: string,
    @Res() res: Response,
  ): Promise<void> {
    const user = await this.bearer.optionalUser(req.headers.authorization);
    const pkg = await this.readService.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);

    const row = await this.readService.resolveTarballFile(pkg, file);
    if (row === null) {
      throw apiError.notFound(
        `Tarball ${file} not found (expected ${tarballFileName(pkg.id, '<version>')})`,
      );
    }

    const etag = strongETag(row.sha256);
    res.setHeader('ETag', etag);
    res.setHeader(
      'Cache-Control',
      pkg.visibility === 'public' ? 'public, max-age=31536000, immutable' : 'private, no-store',
    );
    if (ifNoneMatchSatisfied(req.headers['if-none-match'], etag)) {
      res.status(304);
      res.end();
      return;
    }

    const object = await this.storage.getTarball(pkg.id, row.version);
    if (object === null) throw apiError.notFound('Tarball object missing from storage');

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', String(object.contentLength ?? row.size));

    // Async download accounting (§6.1): fire-and-forget, 200s only.
    this.counter.countDownload(pkg.id);

    object.stream.on('error', (error: Error) => {
      // Headers may already be flushed; tearing down is all that remains.
      res.destroy(error);
    });
    object.stream.pipe(res);
  }
}
