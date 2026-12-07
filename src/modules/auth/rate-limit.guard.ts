import { HttpException, HttpStatus, Injectable, type ExecutionContext } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerLimitDetail } from '@nestjs/throttler';

/**
 * ThrottlerGuard variant that emits the registry error contract
 * ({"error":{"code","message"}}, §7) instead of the default
 * ThrottlerException body. Use together with @Throttle(...) on specific
 * routes — the throttler is NOT registered globally (RG-1-5: global off,
 * targeted on). Needs ThrottlerModule.forRoot(...) imported by the
 * consuming module (AuthModule imports it and re-exports nothing; import
 * ThrottlerModule yourself for additional guarded routes).
 */
@Injectable()
export class ContractRateLimitGuard extends ThrottlerGuard {
  protected async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    void context;
    void detail;
    throw new HttpException(
      { error: { code: 'rate_limited', message: 'Too many requests, retry later' } },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
