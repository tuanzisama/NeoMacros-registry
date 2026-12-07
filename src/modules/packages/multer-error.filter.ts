/**
 * Maps multer errors from FileInterceptor onto the registry error contract
 * (scoped to the publish controller via @UseFilters — never global).
 *   LIMIT_FILE_SIZE    → 413 size_exceeded (the hard upload cap; the exact
 *                        §8.1 limit is enforced in pipeline step 6)
 *   LIMIT_FIELD_VALUE  → 422 invalid_manifest (multipart field too large)
 *   other MulterErrors → 400 invalid_request
 * Everything else falls back to Nest's default handling via BaseExceptionFilter.
 */
import { ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { ApiError, apiError } from '../../common/api-error';

function multerErrorCode(exception: unknown): string | null {
  if (!(exception instanceof Error)) return null;
  if (exception.name !== 'MulterError') return null;
  return (exception as Error & { code?: string }).code ?? '';
}

@Catch()
export class MulterErrorFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const code = multerErrorCode(exception);
    if (code === null) {
      super.catch(exception, host);
      return;
    }
    const response = host.switchToHttp().getResponse<{ status: (n: number) => { json: (b: unknown) => void } }>();
    let mapped: ApiError;
    if (code === 'LIMIT_FILE_SIZE') {
      mapped = apiError.sizeExceeded('uploaded tarball exceeds the hard upload cap');
    } else if (code === 'LIMIT_FIELD_VALUE') {
      mapped = apiError.invalidManifest('multipart field exceeds its size limit', [
        { path: '', message: 'a multipart field (e.g. manifest) exceeds its size limit' },
      ]);
    } else {
      mapped = apiError.invalidRequest(`multipart upload rejected: ${code}`);
    }
    response.status(mapped.getStatus()).json(mapped.getResponse());
  }
}
