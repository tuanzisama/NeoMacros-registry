# 部署 Runbook（云原生，docs/registry-design.md §12）

## 形态

单容器跑 NestJS（`Dockerfile`，multi-stage → node:22-alpine，运行时下限 **node ≥22.12**）；托管 PostgreSQL + S3 兼容对象存储，云厂商无关。

## 环境变量（完整契约见 `.env.example`）

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | 托管 PG 连接串（Neon/Supabase/RDS 均可） |
| `S3_ENDPOINT/S3_REGION/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY` | S3 兼容桶；**开版本化**（tarball 误删兜底） |
| `BETTER_AUTH_SECRET` | ≥32 字符随机串 |
| `BETTER_AUTH_URL` | 对外 base URL（OAuth 回调按它派生） |
| `GITHUB_CLIENT_ID/SECRET` | GitHub OAuth App；回调 `<BETTER_AUTH_URL>/api/auth/callback/github` |
| `REGISTRY_NAME` / `ALLOW_PRIVATE_PACKAGES=false` | 官方实例全公开（裁定 U-R9） |
| `CORS_ORIGINS` | editor 的 dev/prod 地址（逗号分隔） |
| `ADMIN_BOOTSTRAP_EMAIL` | 首个 admin 引导（用户须先注册，启动时自动提升；不存在仅 warn） |
| `PORT` / `MAX_TARBALL_MB` / `MAX_FILES` / `MAX_DEPENDENCIES` | 可选覆盖 |

## 启动

```bash
docker build -t neomacros-registry .
docker run -d --env-file .env -p 3000:3000 neomacros-registry
```

入口脚本自动先跑迁移（`node dist/db/migrate.js`）再起服务；`/health` 有 HEALTHCHECK（DB ping 失败 503）。

## 例行

- **备份**：托管 PG 自带快照 + 每日 `pg_dump` 到桶；S3 版本化兜底 tarball。
- **Schema 漂移**：CI 的 `node scripts/check-schema.mjs` 对比 vendored 清单 Schema 与 Docs 仓 canonical 副本；生产建议 `SCHEMA_REMOTE_URL` pin 到 commit。
- **限流**：login/sign-up/search/report 为进程内固定窗口——多副本部署需换共享存储（Redis）后再水平扩容；api-key 校验限流已在插件级关闭（auth.ts 注释）。
- **日志**：Nest 默认输出 stdout，接托管日志即可；`/metrics` 留二期。

## 已知环境限制（本地开发）

本机 docker 镜像源对 `minio/minio` 返回 401（docker.io 直连不可达），dev compose 的 minio 起不来——e2e 已内置进程内 S3 桩（同一 AWS SDK 代码路径），不影响 CI/生产；本地要跑真 MinIO 时换镜像源或预导入镜像。
