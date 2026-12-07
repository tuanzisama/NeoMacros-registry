/**
 * AdminService — R-P3 (RG-3-3) admin surface logic (§8.4):
 *   users list / ban (封禁, effect per R-P1: login + all bearer checks 401/403)
 *   reports list / disposition (open → resolved | dismissed)
 *   (strong version delete lives in GovernanceService.unpublish adminBypass)
 *
 * Every action lands in audit_log (§8.4 "治理留痕") with the acting admin as
 * actor. The controller resolves the admin identity via BearerAuthService —
 * RequireAdminGuard (auth module) has already enforced role=admin.
 *
 * better-auth `user` columns are camelCase (Kysely adapter default — same
 * shape bearer.ts/whoami.controller read: displayName, createdAt, …).
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { DB } from '../../db';
import type { JsonObject } from '../../db/types';
import type { AuthedUser } from '../packages/bearer';
import { asRegistryDb, type RegistryDb } from '../packages/db-views';

export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const ADMIN_LIST_DEFAULT_LIMIT = 50;
export const ADMIN_LIST_MAX_LIMIT = 200;

export interface AdminUserEntry {
  id: string;
  username: string | null;
  displayName: string | null;
  email: string | null;
  role: string;
  banned: boolean;
  createdAt: string | null;
}

export interface AdminUserPage {
  users: AdminUserEntry[];
  total: number;
}

export interface AdminReportEntry {
  id: string;
  packageId: string;
  reporter: string | null;
  reason: string;
  detail: string | null;
  status: ReportStatus;
  createdAt: string | null;
}

export interface AdminReportPage {
  reports: AdminReportEntry[];
  total: number;
}

export interface AdminAuditEntry {
  id: string;
  actor: string;
  action: string;
  subject: string;
  detail: JsonObject | null;
  at: string;
}

/** better-auth user row (camelCase columns — see file header). */
interface AdminUserRow {
  id: string;
  username: string | null;
  displayName: string | null;
  email: string | null;
  role: string | null;
  banned: boolean | null;
  createdAt: Date | null;
}

@Injectable()
export class AdminService {
  constructor(@Inject(DB) private readonly db: Kysely<unknown>) {}

  // ---- users -----------------------------------------------------------------

  async listUsers(limitRaw: unknown, offsetRaw: unknown): Promise<AdminUserPage> {
    const { limit, offset } = this.parseListRange(limitRaw, offsetRaw);
    const db = this.userDb();
    const rows = await db
      .selectFrom('user')
      .select(['id', 'username', 'displayName', 'email', 'role', 'banned', 'createdAt'])
      .orderBy('createdAt', 'desc')
      .orderBy('id', 'asc')
      .limit(limit)
      .offset(offset)
      .execute();
    const totalRow = await db
      .selectFrom('user')
      .select((eb) => eb.fn.countAll<number>().as('total'))
      .executeTakeFirst();

    return {
      users: rows.map(
        (row): AdminUserEntry => ({
          id: row.id,
          username: row.username,
          displayName: row.displayName,
          email: row.email,
          role: row.role ?? 'user',
          banned: row.banned ?? false,
          createdAt: row.createdAt ? row.createdAt.toISOString() : null,
        }),
      ),
      total: Number(totalRow?.total ?? 0),
    };
  }

  /** 封禁/解封 (§4.1). Banned accounts fail login + every bearer check (R-P1). */
  async setBan(admin: AuthedUser, userId: string, banned: unknown): Promise<AdminUserEntry> {
    if (typeof banned !== 'boolean') {
      throw apiError.invalidRequest('body must be {"banned": boolean}');
    }
    const db = this.userDb();
    const target = await db
      .selectFrom('user')
      .select(['id', 'username', 'role'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!target) throw apiError.notFound(`User ${userId} not found`);
    if (target.id === admin.id && banned) {
      throw apiError.invalidRequest('admins cannot ban themselves');
    }

    const updated = await db
      .updateTable('user')
      .set({ banned })
      .where('id', '=', userId)
      .returning(['id', 'username', 'displayName', 'email', 'role', 'banned', 'createdAt'])
      .executeTakeFirst();

    await this.audit(admin, 'ban', userId, { banned, username: target.username });

    const row = updated ?? (await this.loadUserRow(userId));
    return {
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      email: row.email,
      role: row.role ?? 'user',
      banned: row.banned ?? false,
      createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    };
  }

  // ---- reports -----------------------------------------------------------------

  async listReports(
    statusRaw: unknown,
    limitRaw: unknown,
    offsetRaw: unknown,
  ): Promise<AdminReportPage> {
    const { limit, offset } = this.parseListRange(limitRaw, offsetRaw);
    let status: ReportStatus | null = null;
    if (typeof statusRaw === 'string' && statusRaw.length > 0) {
      if (!(REPORT_STATUSES as readonly string[]).includes(statusRaw)) {
        throw apiError.invalidRequest(`status must be one of ${REPORT_STATUSES.join('|')}`);
      }
      status = statusRaw as ReportStatus;
    }

    const db: RegistryDb = asRegistryDb(this.db);
    const rows = status === null
      ? await db
          .selectFrom('reports')
          .selectAll()
          .orderBy('created_at', 'desc')
          .limit(limit)
          .offset(offset)
          .execute()
      : await db
          .selectFrom('reports')
          .selectAll()
          .where('status', '=', status)
          .orderBy('created_at', 'desc')
          .limit(limit)
          .offset(offset)
          .execute();
    const totalRow = status === null
      ? await db
          .selectFrom('reports')
          .select((eb) => eb.fn.countAll<number>().as('total'))
          .executeTakeFirst()
      : await db
          .selectFrom('reports')
          .select((eb) => eb.fn.countAll<number>().as('total'))
          .where('status', '=', status)
          .executeTakeFirst();

    return {
      reports: rows.map((row) => this.reportEntryOf(row)),
      total: Number(totalRow?.total ?? 0),
    };
  }

  /** Disposition (§8.4): open → resolved | dismissed (re-open allowed). */
  async setReportStatus(
    admin: AuthedUser,
    reportId: string,
    statusRaw: unknown,
  ): Promise<AdminReportEntry> {
    if (
      typeof statusRaw !== 'string' ||
      !(REPORT_STATUSES as readonly string[]).includes(statusRaw)
    ) {
      throw apiError.invalidRequest(`status must be one of ${REPORT_STATUSES.join('|')}`);
    }
    const status = statusRaw as ReportStatus;

    const db: RegistryDb = asRegistryDb(this.db);
    const existing = await db
      .selectFrom('reports')
      .selectAll()
      .where('id', '=', reportId)
      .executeTakeFirst();
    if (!existing) throw apiError.notFound(`Report ${reportId} not found`);

    const updated = await db
      .updateTable('reports')
      .set({ status })
      .where('id', '=', reportId)
      .returningAll()
      .executeTakeFirst();

    await this.audit(admin, 'report_disposition', reportId, {
      status,
      packageId: existing.package_id,
      previousStatus: existing.status,
    });
    return this.reportEntryOf(updated ?? existing);
  }

  // ---- audit log ----------------------------------------------------------------

  /** Read-only audit tail (console support; §8.4 留痕的可见面). */
  async listAudit(limitRaw: unknown): Promise<{ entries: AdminAuditEntry[] }> {
    const { limit } = this.parseListRange(limitRaw, 0);
    const db: RegistryDb = asRegistryDb(this.db);
    const rows = await db
      .selectFrom('audit_log')
      .selectAll()
      .orderBy('at', 'desc')
      .limit(limit)
      .execute();
    return {
      entries: rows.map((row) => ({
        id: row.id,
        actor: row.actor,
        action: row.action,
        subject: row.subject,
        detail: row.detail,
        at: row.at.toISOString(),
      })),
    };
  }

  // ---- helpers -------------------------------------------------------------------

  private reportEntryOf(row: {
    id: string;
    package_id: string;
    reporter: string | null;
    reason: string;
    detail: string | null;
    status: string;
    created_at: Date | null;
  }): AdminReportEntry {
    return {
      id: row.id,
      packageId: row.package_id,
      reporter: row.reporter,
      reason: row.reason,
      detail: row.detail,
      status: (REPORT_STATUSES as readonly string[]).includes(row.status)
        ? (row.status as ReportStatus)
        : 'open',
      createdAt: row.created_at ? row.created_at.toISOString() : null,
    };
  }

  private async loadUserRow(userId: string): Promise<AdminUserRow> {
    const row = await this.userDb()
      .selectFrom('user')
      .select(['id', 'username', 'displayName', 'email', 'role', 'banned', 'createdAt'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!row) throw apiError.notFound(`User ${userId} not found`);
    return row;
  }

  /** The better-auth user table cast to its admin view. */
  private userDb(): Kysely<{ user: AdminUserRow }> {
    return this.db as unknown as Kysely<{ user: AdminUserRow }>;
  }

  private parseListRange(limitRaw: unknown, offsetRaw: unknown): { limit: number; offset: number } {
    const issues: string[] = [];
    let limit = ADMIN_LIST_DEFAULT_LIMIT;
    if (limitRaw !== undefined && limitRaw !== null && limitRaw !== '') {
      const parsed = Number(String(limitRaw));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > ADMIN_LIST_MAX_LIMIT) {
        issues.push(`limit must be an integer between 1 and ${ADMIN_LIST_MAX_LIMIT}`);
      } else {
        limit = parsed;
      }
    }
    let offset = 0;
    if (offsetRaw !== undefined && offsetRaw !== null && offsetRaw !== '') {
      const parsed = Number(String(offsetRaw));
      if (!Number.isInteger(parsed) || parsed < 0) {
        issues.push('offset must be a non-negative integer');
      } else {
        offset = parsed;
      }
    }
    if (issues.length > 0) {
      throw apiError.invalidRequest('invalid list parameters: ' + issues.join('; '));
    }
    return { limit, offset };
  }

  private async audit(
    admin: AuthedUser,
    action: string,
    subject: string,
    detail: JsonObject,
  ): Promise<void> {
    const db: RegistryDb = asRegistryDb(this.db);
    await db
      .insertInto('audit_log')
      .values({ actor: admin.id, action, subject, detail })
      .execute();
  }
}
