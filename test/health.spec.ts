/**
 * RG-0-3 unit tests — GET /health ok/degraded paths (§7.1).
 * Direct controller instantiation with a fake pg Pool; no DB required.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import type { Pool } from 'pg';
import { HealthController } from '../src/modules/registry/health.controller';

function poolWith(query: () => Promise<unknown>): Pool {
  return { query } as unknown as Pool;
}

describe('GET /health (unit)', () => {
  it('returns ok with an integer uptimeSeconds when the DB ping succeeds', async () => {
    const pool = poolWith(async () => ({ rows: [], rowCount: 0, fields: [], command: '' }));
    const res = await new HealthController(pool).check();

    expect(res).toEqual({ status: 'ok', db: true, uptimeSeconds: expect.any(Number) });
    expect(Number.isInteger(res.uptimeSeconds)).toBe(true);
    expect(res.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('answers 503 {"status":"degraded","db":false} when the DB ping fails', async () => {
    const pool = poolWith(async () => {
      throw new Error('connect ECONNREFUSED');
    });

    let caught: unknown;
    try {
      await new HealthController(pool).check();
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ServiceUnavailableException);
    const err = caught as ServiceUnavailableException;
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toEqual({ status: 'degraded', db: false });
  });
});
