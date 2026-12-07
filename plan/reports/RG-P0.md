# RG-P0 报告（2026-12-07，主线汇总）

## 结论

**R-P0 完成**。脚手架、better-auth spike 四件、领域表迁移、CI/compose 全部落地；带库集成验证全绿（4 suites / 25 tests），生产路径冒烟通过。未 commit（等用户发话），未建远程。

子报告：`plan/reports/RG-P0-auth.md`（子代理 A，两轮）· `plan/reports/RG-P0-db.md`（子代理 B）。

## 交付清单

| 类别 | 内容 |
| --- | --- |
| 脚手架 | NestJS 12.6.3（platform-express/Express 5.3）+ TS ^5.9.3 strict + eslint 10 flat + jest 30/ts-jest；模块分层 auth/registry/db/config；CI（pg service + NODE_OPTIONS + node 24）；docker-compose.dev.yml（pg16@54329 + minio）；.env.example（完整 §12 契约） |
| auth（RG-0-2） | `createAuth`（Kysely adapter、emailAndPassword、username 插件 + slug/immutable 校验、role/banned/displayName additionalFields、GitHub 条件注册）+ `mountBetterAuth`（`/api/auth`）；`POST /-/v1/login`、`GET /-/whoami` 控制器；`@better-auth/api-key`@1.7.29 转正（`neom_`+40 位字母数字）；13→15 条 auth e2e（含坏 key 401、session token 401） |
| db（RG-0-3） | `0001_domain_tables` 迁移（§6.1 六表 + 4 索引 + visibility CHECK + down；FK 不落库，理由在文件头）；`src/db/types.ts` 六表 Kysely 接口；`GET /health`（200/503）；`GET /-/v1/registry-info`（完整 §7.1 payload）；6 单测 + 4 e2e |
| 迁移器 | `src/db/migrate.ts`：Kysely migrator CLI（`pnpm db:migrate`）+ 可复用 `migrateToLatest`（测试/启动检查共用）；干净库首跑 Success、重放无操作 |

## 集成验证（主线，compose pg 54329）

`lint → typecheck → db:migrate 重放 → test → build` 全链绿；**4 suites / 25 tests 全过**（auth + registry 两套 e2e 共库合跑）；`node dist/main.js` 冒烟：`/health` 200 `{"status":"ok","db":true}`、`/-/v1/registry-info` 完整 payload、无鉴权 `/-/whoami` 401。

## 关键勘误（与方案/常识预期不同，后续开发必读）

1. **Nest 12 API**：`enableShutdownIfNeeded` → **`enableShutdownHooks`**；实例中间件（create→listen 之间的 `app.use`）**先于** body parser 与 router 注册（源码核实）。
2. **kysely 0.29**：`Migrator`/`Migration*` 类型必须从 `'kysely/migration'` 子路径导入——根索引导出的是 branded 占位类型（编译期陷阱）。
3. **ESM 三角**：NestJS 12 / kysely / better-auth 全 ESM-only → jest 必须 `NODE_OPTIONS=--experimental-vm-modules`（test script 已包 cross-env）；该要求是 **jest 专属**，生产只需 **node ≥22.12**（原生 require(esm)，22.23.5 实测）；jest 的 `vm.SourceTextModule#hasAsyncGraph` 才要 24.9+。§12 基础镜像维持 `node:22-alpine`。
4. **tsx 不发 `emitDecoratorMetadata`**：`pnpm dev` 下构造函数按类型注入为 undefined——**所有运行时 DI 一律显式 `@Inject(...)`**（RG-0-2/0-3 两处均已照此修复，R-P1 起是硬规约）。
5. **better-auth 1.7.29**：api-key 插件 1.7.4 起拆出核心（`@better-auth/api-key`，与核心同版本号）；`verifyApiKey` owner 字段实为 `referenceId`（文档滞后，仍写 userId）；better-call 1.4.6 会把已解析 body 重序列化 → **保留全局 parser**，无需 raw-body 特殊处理；plugins 数组必须内联传给 betterAuth，提出去加宽类型注解会让 `auth.api` 字面量类型退化。
6. **工具链**：TS 7.0.2 主动规避（`emitDecoratorMetadata` 风险）pin ^5.9；pnpm 12 构建脚本放行走 `pnpm approve-builds --all`（`pnpm.onlyBuiltDependencies` 字段已失效）；node/pnpm 经 `mise x pnpm@12.25.1`。

## 与方案的偏差记录

| 方案原文 | 实际 | 已回填 docs/ |
| --- | --- | --- |
| §5.1 `neom_<40hex>` | `neom_` + 40 位 a-zA-Z0-9 | §5.1 ✅ |
| §5.1 api-key 插件在核心 | 独立包 `@better-auth/api-key`；owner 字段 `referenceId` | §5.1 ✅ |
| §12 node:22-alpine（无下限） | 运行时 ≥22.12；jest 24.9+（CI-only） | §12 ✅ |
| §13 RG-0-2「Drizzle adapter」 | ORM=Kysely（2026-12-07 用户裁定），账号表走 better-auth 自带 migration API，CLI 仅备选 | §6.1/§13/B-R1 ✅ |
| §13 规模预估 NestJS 11 | 实际 12.6.3 | 台账 ✅ |

## R-P1 待接清单（开工时从这里接）

- RG-1-1 注册/登录全套 + GitHub OAuth（socialProviders 已条件注册，缺回调页与首次改名窗口；admin 引导 RG-1-4 的 `ADMIN_BOOTSTRAP_EMAIL` 逻辑未实现）
- RG-1-2 api-key 已有底座（创建/校验/撤销的 HTTP 端点与「只显示一次」策略未做）
- RG-1-3 `/-/v1/login` 已过 spike，封禁语义（`banned` 字段已有，强制 401 逻辑未接）
- RG-1-5 限流（`@nestjs/throttler` 未装）
- 硬规约提醒：运行时 DI 显式 `@Inject`；plugins 数组内联；jest 必须经 `pnpm test`（自带 NODE_OPTIONS）
