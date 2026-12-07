# RG-0-3 报告 — 领域表 Kysely 迁移 + /health + /-/v1/registry-info

日期：2026-12-07 · 环境：Windows + Git Bash · mise pnpm@12.25.1 · node v24.22.3 · compose pg16（127.0.0.1:54329）

## 交付物

| 文件 | 内容 |
| --- | --- |
| `src/db/migrations/0001_domain_tables.ts` | §6.1 全部 6 张领域表 + 4 个索引，含 `down`（反序 `dropTable().ifExists()`） |
| `src/db/types.ts` | 每表一个 Kysely 接口（`ColumnType<Select, Insert, Update>` 精确形态）；`Database` 聚合类型按计划留给 R-P2 收口 |
| `src/modules/registry/health.controller.ts` | GET /health（注入 PG_POOL，`pingDb`） |
| `src/modules/registry/registry-info.controller.ts` | GET /-/v1/registry-info（§7.1 形状，ConfigService 注入） |
| `src/modules/registry/registry.module.ts` | 注册两个 controller（空壳填充） |
| `test/registry-info.spec.ts` | env→payload 映射单测 ×4（stub ConfigService，无 DB） |
| `test/health.spec.ts` | /health ok / 503 degraded 两路单测（fake pool，无 DB） |
| `test/registry.e2e-spec.ts` | `DATABASE_URL` 存在才跑（`describe` 三元门控）；beforeAll `migrateToLatest(db)`（import 自 `src/db/migrate.ts`）→ supertest 断言两端点 + 断言表已建 + `migrateToLatest` 重放幂等 |

## 设计决定

- **无数据库级 FK**（写进迁移文件头注释）：`owner_user_id` / `published_by` / `reporter` 指向 better-auth CLI 自管的 `user` 表，建表时序不定，FK 会卡干净库的迁移顺序；引用完整性由应用层（发布/举报流程只接受 better-auth 返回的 user id）保证。
- **`reports.created_at` 未加 NOT NULL**：任务规格对 reports 显式逐列标注可空性而此处只写 `default now()`（其余表均写 NOT NULL），按字面实现，代码有注释。需要收紧的话 R-P2 一并处理。
- **`package_versions_package_id_idx` 按 §6.1 保留**：复合 PK 最左前缀已覆盖 `package_id` 查询，该索引技术上冗余；迁移文件有注释说明，不影响语义。
- capabilities 的 search/distTags/deprecate 恒 false，注释注明 R-P3 打开。

## 迁移清单与实际执行

迁移文件：`0001_domain_tables.ts`（唯一）。表：`packages`、`package_versions`、`dist_tags`、`downloads_daily`、`reports`、`audit_log`；索引：`packages_owner_user_id_idx`、`package_versions_package_id_idx`、`reports_package_id_status_idx`、`audit_log_at_idx`；约束：4 个复合/单列 PK + `packages_visibility_check`（`visibility in ('public','private')`）。

干净库首跑（`docker compose -f docker-compose.dev.yml up -d postgres` 后，public schema 0 表 → 执行 `pnpm db:migrate`）：

```
$ tsx src/db/migrate.ts
db:migrate: 0001_domain_tables (Up) -> Success
```

重放（第二次 + 第三次，均无输出，exit 0，`kysely_migration` 仍只有 1 行 `0001_domain_tables`）：

```
$ tsx src/db/migrate.ts
（无迁移执行，exit 0）
```

psql 实测 DDL 与规格一致（节选）：`packages.visibility` varchar NOT NULL default 'public' + CHECK；`package_versions` 复合 PK `(package_id, version)`、`manifest` jsonb NOT NULL、`dependencies/services/engines` default `'{}'::jsonb`、`sha256 char(64)`、`reports.id` uuid default `gen_random_uuid()`（PG16 内建，未装 pgcrypto）、`audit_log.id` bigserial。索引 10 个（含 PK 唯一索引），全部符合 §6.1。

## 端点实际响应（tsx 起 dev server，compose pg）

GET /health → **200**

```json
{"status":"ok","db":true,"uptimeSeconds":7}
```

GET /-/v1/registry-info → **200**（未设覆盖 env，走默认值）

```json
{"schema":1,"name":"NeoMacros Registry","capabilities":{"search":false,"distTags":false,"deprecate":false,"privatePackages":false},"authModes":["bearer","anonymous"],"limits":{"maxTarballMb":10,"maxFiles":200,"maxDependencies":32}}
```

GET /health（DATABASE_URL 指向 59999 死端口实例）→ **503**

```json
{"status":"degraded","db":false}
```

supertest e2e（显式 env：REGISTRY_NAME='E2E Registry'、ALLOW_PRIVATE_PACKAGES='true'、MAX_TARBALL_MB=25、MAX_FILES=111、MAX_DEPENDENCIES=7）对相同 payload 断言精确相等，含 env 覆盖路径。

## 测试清单与结果

| 套件 | 用例 | 无 DB | 有 DB（compose pg） |
| --- | --- | --- | --- |
| test/health.spec.ts | ok 路径 / 503 degraded 路径 | PASS ×2 | PASS ×2 |
| test/registry-info.spec.ts | 默认值映射 / ALLOW_PRIVATE_PACKAGES=true / REGISTRY_NAME+MAX_* 覆盖 / schema+authModes 恒定 | PASS ×4 | PASS ×4 |
| test/registry.e2e-spec.ts | 迁移建表断言 /health /registry-info / migrateToLatest 重放幂等 | SKIPPED ×4 | PASS ×4 |

验收命令结果：

- `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm build` ✅
- `pnpm test`（无 DATABASE_URL）：`Test Suites: 1 skipped, 2 passed` · `Tests: 4 skipped, 6 passed` ✅
- `pnpm test`（DATABASE_URL=compose pg + `NODE_OPTIONS=--experimental-vm-modules`）：`Test Suites: 3 passed` · `Tests: 10 passed` ✅
- `pnpm db:migrate` 干净库 ✅ / 重放无操作 ✅

## 环境坑（重要，影响后续任务）

1. **jest 需要 `NODE_OPTIONS=--experimental-vm-modules`**。NestJS 12（@nestjs/common/config/testing）与 kysely 0.29 均为 ESM-only；jest 30.5.2 的 CJS runtime 里 require(ESM) 走 `vm.SourceTextModule` 兜底，该能力只在 Node 带 `--experimental-vm-modules` 时存在（实测 node v24.22.3，`supportsSyncEvaluate` 即检测 `SourceTextModule.prototype.hasAsyncGraph`）。不加此 env，任何 import 了 AppModule/kysely/@nestjs/testing 的测试都会 `Must use import to load ES Module`。package.json 的 test script 归属他人，无法由我改；**建议 CI / package.json 把 test 命令带上 `NODE_OPTIONS=--experimental-vm-modules`**（RG-0-2 的 `test/auth.esm-probe.e2e-spec.ts` 正是在探测同一问题，其后已被其作者移除）。
2. **tsx（esbuild）不发 `emitDecoratorMetadata`**：`pnpm dev` 下构造函数按类型注入 ConfigService 得到 undefined（`Cannot read properties of undefined (reading 'get')`，运行时 500）。解法：controller 用显式 `@Inject(ConfigService)`（已改，tsx 与 tsc 双路径实测通过）。`pnpm build`（tsc）路径本身没问题；auth 侧 controller 若按类型注入也会有同样问题，请 RG-0-2 注意。
3. compose pg 首次 `up` 要拉镜像，本机网络较慢（约数分钟）；`docker info` 未就绪时需先等 Docker Desktop 引擎起来。
4. @types/jest 30 的 `Describe` 类型没有 `skipIf`（运行时支持但缺类型声明），e2e 用等价三元门控 `(DATABASE_URL ? describe : describe.skip)`。

## 未做 / 遗留

- 未 git commit（按指示）。
- `Database` 聚合类型按计划延后到 R-P2（含 better-auth 表收口）。
- `reports.created_at` 可空（按规格字面）；R-P2 若要收紧，加一条 ALTER 迁移即可。
