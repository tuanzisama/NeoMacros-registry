# Registry 实施台账（NeoMacros-registry）

| 项 | 内容 |
| --- | --- |
| 方案 | `docs/registry-design.md`（§13 是任务来源；§15 假设 B-R1–B-R17 未否决即采用） |
| 基线 | 空仓 main 零提交（2026-12-07 开工）。机器事实：node/pnpm 走 `mise x pnpm@12.25.1`（node 24.22.3，不在 PATH）；Docker 29.8 + Compose v5.5；npm 默认源 |
| 裁定 | 2026-12-07 ORM=**Kysely**（用户裁定，B-R1 否决）：drizzle-orm/drizzle-kit 卸载；better-auth 走**内置 Kysely adapter**，账号表由 `@better-auth/cli` 管理不进迁移；领域表迁移 = `src/db/migrations/*.ts`（Kysely migrator）。版本落点：NestJS 12.6.3 · better-auth 1.7.29 · kysely 0.29.9 · TS ^5.9.3（7.x 主动规避：emitDecoratorMetadata 风险）· jest 30 · eslint 10 |
| 规则 | **本文件是进度的唯一来源**，新会话从这里接着做；报告在 `plan/reports/RG-P*.md`；本仓 `plan/` 入库（无 mod 仓的 gitignore 惯例）；**无远程，推送由用户决定；提交须用户发话** |
| 目标版本 | registry 协议 v1 · 配套 mod 0.10.0（见方案头表） |
| 命令 | 一律 `mise x pnpm@12.25.1 -- pnpm -C /c/Projects/fabric-mod/NeoMacros-registry <cmd>`；本地开发依赖 `docker compose -f docker-compose.dev.yml up -d` |

状态取值：`未开始` / `进行中` / `已完成` / `阻塞`。

## R-P0 — 仓库启动与 spike（2026-12-07 开工）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| RG-0-1 | NestJS 脚手架：pnpm + TS strict + eslint + jest、模块分层（auth/registry/db/config）、CI 骨架 | 已完成 | — | 主线基建。实测版本：NestJS **12.6.3**（方案预估 11）、better-auth 1.7.29、kysely 0.29.9、TS ^5.9.3（7.0.2 主动规避）、jest 30、eslint 10。勘误四条（详见 RG-P0.md）：Nest12 `enableShutdownHooks` 改名、kysely 0.29 迁移类型走 `kysely/migration` 子路径、pnpm 12 用 `approve-builds --all`、tsx 不发 emitDecoratorMetadata |
| RG-0-2 | better-auth spike 四件：① toNodeHandler 挂载 + raw body 冲突解法 ② api-key 插件 + Bearer ③ Kysely adapter（内置）账号表 ④ `/-/v1/login` 走 `auth.api.*` 内部调用 | 已完成 | — | 子代理 A（两轮）。四件全过：① 保留全局 parser（better-call 1.4.6 会重序列化已解析 body；Nest12 实例中间件先于 parser，源码核实）② `@better-auth/api-key`@1.7.29（1.7.4 起拆出核心）已转正：`neom_`+40 位字母数字（方案 §5.1 的 40hex 已修正）；`verifyApiKey` owner 字段实为 `referenceId` ③ 账号表 = `getMigrations(auth.options).runMigrations()`（`better-auth/db/migration`，幂等，e2e beforeAll 自动建——**CI 免专门步骤**）④ login/whoami 走 `auth.api.signInEmail/signInUsername/createApiKey/verifyApiKey`；username 插件无 emailOrUsername 组合登录，控制器按 `@` 分发；session token 打 whoami 401 已验证（§5.1 口径）。node 判定：jest 24.9+ / 生产 ≥22.12。**R-P1 遗留**：坑②的规约（tsx 无 metadata）后续 controller 一律显式 `@Inject`；plugins 数组必须内联否则字面量类型退化。报告 `plan/reports/RG-P0-auth.md` |
| RG-0-3 | docker-compose（主线预置）+ **领域表 Kysely 迁移**（§6.1：packages/package_versions/dist_tags/downloads_daily/reports/audit_log）+ migrate 接线；顺带 `/health`（DB ping）与 `/-/v1/registry-info` | 已完成 | — | 子代理 B。0001 迁移（六表+4 索引+visibility CHECK+down；FK 不落库的理由在文件头注释）；干净库首跑 Success、重放无操作；/health 200/503 与 registry-info 两路 env 实测；测试 6 单测+4 e2e（DATABASE_URL 门控全过）。**待主线接线两坑**：① jest 需 `NODE_OPTIONS=--experimental-vm-modules`（Nest12/kysely ESM-only，待改 package.json test script 或 CI env）② tsx 不发 emitDecoratorMetadata——运行时构造器按类型注入为 undefined，须显式 `@Inject(...)`（B 已自修，A 同样适用）。报告 `plan/reports/RG-P0-db.md` |

**Phase 验收**：`lint / typecheck / test / build` 全绿（tests 无 DB 时 skip 为 0 失败，有 DB 时全跑）；compose 起 pg/minio；spike 四件各有可跑用例；迁移文件由 B 产出，集成阶段在 compose pg 上全量重放 `pnpm db:migrate` 验证。

**集成结果（2026-12-07，主线）**：全部达成——compose pg（54329）健康；`db:migrate` 重放无操作；带库全量验证 `lint/typecheck/test/build` 全绿，**4 suites / 25 tests 全过**（A/B 两套 e2e 共库合跑）；`node dist/main.js` 生产冒烟：/health 200、/-/v1/registry-info 完整 §7.1 payload、无鉴权 /-/whoami 401。Phase 汇总报告 `plan/reports/RG-P0.md`。

## 后续 Phase（开工时补行）

R-P1 账号与鉴权（RG-1-1…RG-1-5）· R-P2 包核心（RG-2-1…RG-2-4）· R-P3 发现与治理（RG-3-1…RG-3-4）· R-P4 mod 端（M-R-1…M-R-7）· R-P5 editor（E-R-1…E-R-5）· R-P6 Docs/部署（F-R-1…F-R-4）。任务定义见方案 §13。
