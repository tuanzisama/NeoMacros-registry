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
| RG-0-1 | NestJS 脚手架：pnpm + TS strict + eslint + jest、模块分层（auth/registry/db/config）、CI 骨架 | 已完成 | `71459cd` | 主线基建。实测版本：NestJS **12.6.3**（方案预估 11）、better-auth 1.7.29、kysely 0.29.9、TS ^5.9.3（7.0.2 主动规避）、jest 30、eslint 10。勘误四条（详见 RG-P0.md）：Nest12 `enableShutdownHooks` 改名、kysely 0.29 迁移类型走 `kysely/migration` 子路径、pnpm 12 用 `approve-builds --all`、tsx 不发 emitDecoratorMetadata |
| RG-0-2 | better-auth spike 四件：① toNodeHandler 挂载 + raw body 冲突解法 ② api-key 插件 + Bearer ③ Kysely adapter（内置）账号表 ④ `/-/v1/login` 走 `auth.api.*` 内部调用 | 已完成 | `71459cd` | 子代理 A（两轮）。四件全过：① 保留全局 parser（better-call 1.4.6 会重序列化已解析 body；Nest12 实例中间件先于 parser，源码核实）② `@better-auth/api-key`@1.7.29（1.7.4 起拆出核心）已转正：`neom_`+40 位字母数字（方案 §5.1 的 40hex 已修正）；`verifyApiKey` owner 字段实为 `referenceId` ③ 账号表 = `getMigrations(auth.options).runMigrations()`（`better-auth/db/migration`，幂等，e2e beforeAll 自动建——**CI 免专门步骤**）④ login/whoami 走 `auth.api.signInEmail/signInUsername/createApiKey/verifyApiKey`；username 插件无 emailOrUsername 组合登录，控制器按 `@` 分发；session token 打 whoami 401 已验证（§5.1 口径）。node 判定：jest 24.9+ / 生产 ≥22.12。**R-P1 遗留**：坑②的规约（tsx 无 metadata）后续 controller 一律显式 `@Inject`；plugins 数组必须内联否则字面量类型退化。报告 `plan/reports/RG-P0-auth.md` |
| RG-0-3 | docker-compose（主线预置）+ **领域表 Kysely 迁移**（§6.1：packages/package_versions/dist_tags/downloads_daily/reports/audit_log）+ migrate 接线；顺带 `/health`（DB ping）与 `/-/v1/registry-info` | 已完成 | `71459cd` | 子代理 B。0001 迁移（六表+4 索引+visibility CHECK+down；FK 不落库的理由在文件头注释）；干净库首跑 Success、重放无操作；/health 200/503 与 registry-info 两路 env 实测；测试 6 单测+4 e2e（DATABASE_URL 门控全过）。**待主线接线两坑**：① jest 需 `NODE_OPTIONS=--experimental-vm-modules`（Nest12/kysely ESM-only，待改 package.json test script 或 CI env）② tsx 不发 emitDecoratorMetadata——运行时构造器按类型注入为 undefined，须显式 `@Inject(...)`（B 已自修，A 同样适用）。报告 `plan/reports/RG-P0-db.md` |

**Phase 验收**：`lint / typecheck / test / build` 全绿（tests 无 DB 时 skip 为 0 失败，有 DB 时全跑）；compose 起 pg/minio；spike 四件各有可跑用例；迁移文件由 B 产出，集成阶段在 compose pg 上全量重放 `pnpm db:migrate` 验证。

**集成结果（2026-12-07，主线）**：全部达成——compose pg（54329）健康；`db:migrate` 重放无操作；带库全量验证 `lint/typecheck/test/build` 全绿，**4 suites / 25 tests 全过**（A/B 两套 e2e 共库合跑）；`node dist/main.js` 生产冒烟：/health 200、/-/v1/registry-info 完整 §7.1 payload、无鉴权 /-/whoami 401。Phase 汇总报告 `plan/reports/RG-P0.md`。

## R-P1 — 账号与鉴权（2026-12-07 开工，波1 与 R-P2 并行）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| RG-1-1 | 注册/登录全套（username slug 校验/可用性端点、GitHub OAuth 接线与回调、首次改名窗口） | 已完成 | `d2ca0d5` | 子代理 A。`GET /-/v1/username-available`（非法/占用/缺参一律 {available:false}）；`POST /-/v1/me/username` 改名窗口（0 包限制：400 invalid_username / 409 username_taken / 409 rename_window_closed，同步 displayUsername）。**OAuth 回调真路径 = `/api/auth/callback/github`**（任务书猜的 oauth/github/callback 在 1.7.29 不存在，e2e 已断言）；首登 username 经 mapProfileToUser+slugify+冲突后缀 `_2.._99` |
| RG-1-2 | API key 管理端点核验（better-auth 插件自带 /api/auth/api-key/*，session 鉴权）+「只显示一次」口径 | 已完成 | `d2ca0d5` | create/list/delete e2e 走通；**list 根本不回 key 字段**（仅 start/prefix）——「只显示一次」服务端天然强制，R-P5 直接用 start 识别；delete 后 key 401 |
| RG-1-3 | `/-/v1/login` 完善 + 封禁语义（banned → login/api-key/whoami 全 401/403 `banned`） | 已完成 | `d2ca0d5` | banned=true：login 403 banned、whoami/守卫 403 banned；e2e 直改 user 表验证 |
| RG-1-4 | admin 引导（ADMIN_BOOTSTRAP_EMAIL 提升）+ role 守卫 helper（R-P3 admin 用）；registry-info 能力字段补全 | 已完成 | `d2ca0d5` | `bootstrapAdminUser` onModuleInit（存在提升/不存在 warn，幂等）；导出 `RequireAdminGuard`（不注册不 export，消费模块 import AuthModule + @UseGuards；e2e 200/403/401 三态）。registry-info 归 R-P3 未动 |
| RG-1-5 | 限流：login 10/10min/IP · sign-up 5/h/IP（@nestjs/throttler，已装）；publish 20/天/用户 归 RG-2-1 | 已完成 | `d2ca0d5` | login=throttler v6.8 定向（ContractRateLimitGuard 出 429 契约体）；sign-up=mount 层 30 行固定窗口内存限流（无新依赖；多副本共享存储留 R-P6）；429 用例独立 app 隔离 |

## R-P2 — 包核心（2026-12-07 开工，波1 与 R-P1 并行）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| RG-2-1 | 发布管线 §7.3 十步（multipart、Schema+语义校验、命名空间归属、tarball 服务端复核、不可变 409、S3+DB 事务、audit_log、publish 20/天/用户） | 已完成 | `d2ca0d5` | 子代理 C。publish.service 十步逐步法与设计表一一对应；Schema vendored 与 Docs 仓字节一致；语义校验=§3.4 全表移植；不可变 409 预检+事务内竞态兜底；S3 失败补偿删除；409 用例断言 audit 无第二行（零副作用成立） |
| RG-2-2 | packument / 单版本 / tarball GET：ETag、304、immutable 缓存头、下载计数（异步落账 downloads_daily） | 已完成 | `d2ca0d5` | packument 逐字段按 §7.2；私包匿名/非 owner 全端点 404 防枚举；ETag quote 不敏感；下载落账带 flush 钩子供测试 |
| RG-2-3 | dist-tags GET/PUT（latest 自动重算）；visibility 与 ALLOW_PRIVATE_PACKAGES 门 | 已完成 | `d2ca0d5` | latest 保留（发布自动重算）、upsert 语义、audit(action=tag)、invalid_tags 422+issues；**registry-info distTags 能力位已由主线翻 true**（连带修正 3 个 P0 断言） |
| RG-2-4 | 发布测试基建：tar.gz 现场构造 helper + 恶意归档反例（穿越/symlink/超限/清单不匹配） | 已完成 | `d2ca0d5` | build-tarball.ts 零依赖 ustar+PAX 写入器，穿越/symlink/hardlink/双顶层/超条目/超尺寸/坏 gzip/清单不匹配全构造器；45 e2e + 51 单测 |

**波1 集成（主线）**：`lint/typecheck/test/build` 全绿，**8 suites / 144 tests**（auth+publish+registry 共库合跑）；R-P1+R-P2 合并为一个波次提交（app.module 桩与依赖改动纠缠，拆分会产生不可构建中间树——台账两行同指）。主线收尾三件：① **@better-auth/api-key 默认 10 次 verify/天/key 已在插件级关闭**（`rateLimit:{enabled:false}`，§8.1 限流由自家 throttler 承担，auth.ts 注释写明）② `@types/semver` 正规化（删 C 的 shim）③ distTags 能力位翻转。**环境限制**：compose minio 镜像被镜像源 401 挡（docker.io 不可达）——e2e 用进程内 S3 桩回退（同一 AWS SDK 代码路径），S3_ENDPOINT 指向真 MinIO/云 S3 即零改动覆盖；dev 环境补镜像列为手动项。

## R-P4 — mod 端（2026-12-07 开工，与波1 并行；mod 仓 HEAD 叠加在未推送提交之上，未 commit/未 push）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| M-R-1 | RegistryPackument 解析 + fetchPackument（TTL/ETag/304）+ 每源 packument LRU + registry-info 探测 | 已完成 | mod `0a830a8` | 严格解析（形状不对=源错误）；resolveVersion(null) 按 dist-tags.latest |
| M-R-2 | catalog/detail/installed/locate 改走 packument 与 search；删除 MarketplaceIndex 与模板回退 | 已完成 | mod `0a830a8` | main 源码 MarketplaceIndex 零引用；readmeCache/previewFiles 快捷路径全删；planner 改 packument 供给，「下载归档读清单」回退收敛为错误路径；REPLACE/事务/回滚零改动 |
| M-R-3 | 源模型：credentials 换 token、同源隔离复用、`source_credentials_expired`、静态源标 `unsupported_source_protocol` | 已完成 | mod `0a830a8` | 密码不落盘、token 永不回显（只回 tokenIssuedAt）；builtin official 旧 URL 就地升级到 registry.neomacros.tuanzi.ink；专项迁移用例 |
| M-R-4 | install/install-url/resolve/uninstall 全链在 packument 上回归 | 已完成 | mod `0a830a8` | 含 plan 回滚/in_use/consent/plan_stale/engines 422；解包器与哈希口径零改动 |
| M-R-5 | `publish/pack` + `publish/status/{id}` | 已完成 | mod `0a830a8` | pack 后以 inspect 同款规则复核、拒绝待迁移包；octet-stream+X-Neo 五头；**X-Neo-Manifest 为 JSON 字符串编码（HTTP 头禁换行），editor 需 JSON.parse 一次**；pack→模拟上传→安装 provenance 闭环（archiveSha256/fileHashes 逐字节对上） |
| M-R-6 | Web 契约 §9.4 + OpenAPI golden 重录 + stub registry 化 | 已完成 | mod `0a830a8` | golden 经 `JAVA_TOOL_OPTIONS=-Dneomacros.refreshGolden` 官方流程重录（13→15 路径）；login+Bearer 门+304+跨源泄露哨兵沿用 |
| M-R-7 | 版本 0.10.0 + lang en/zh + 命令回归 | 已完成 | mod `0a830a8` | gradle.properties→0.10.0；凭据失效/协议不支持文案挂 /neomacros deps 提示 |

**mod 验证（子代理 D）**：ci.yml 两 job 命令逐条执行；基线 1820 → 动后 **1827 用例 0 失败**（四节点 build）。**mod 侧强依赖字段**（registry 端 R-P3 实现时必须满足，否则按源错误拒绝）：packument 顶层 `latestVersion`、版本 `deprecated`、`dist.fileCount`；search 每源取首页 size=100（>100 包 discover 截断，npm 同款取舍）；catalog 卡片 compat/dependencyCount 在无 engines/依赖明细时退化为 unknown/0。报告 `plan/reports/RG-P4-mod.md`。

## R-P5 — editor（2026-12-07 开工，与 R-P4 并行；editor 仓 HEAD 叠加在未推送提交之上）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| E-R-1 | registry client（Bearer + IndexedDB `registry-tokens` 分库 + 401 旁路 onUnauthorized）+ better-auth client 接线 | 已完成 | editor `2a01917` | base URL 三层：VITE_REGISTRY_URL → localStorage `neomacros-panel-registry-v1` → 官方默认；SettingsView 可改可探测；session 不落盘，刷新后 API key→whoami 恢复 |
| E-R-2 | 账号区：登录/注册弹窗（slug 实时校验）、GitHub OAuth（弹窗流+被拦回退+postMessage）、API keys 页 | 已完成 | editor `2a01917` | key 全文仅创建卡片展示一次，list 按契约只渲染 start/prefix |
| E-R-3 | 发布向导六步（§10.2）+ 「我的包」（deprecate/unpublish 72h/depended_on/dist-tags） | 已完成 | editor `2a01917` | status→pack→直传 PUT；409 version_conflict 明确文案；X-Neo-Manifest 按 mod 0a830a8 口径 JSON 字符串编码解包 |
| E-R-4 | SourcesModal registry 表单（凭据/验证/能力徽标）；详情页弃用横幅与私有徽标；sort 对齐 | 已完成 | editor `2a01917` | 「验证」=验证并添加（偏差记报告 §3）；headers 兜底保留 |
| E-R-5 | dev-stub：`registry.mjs`（9456）+ marketplace.mjs registry 语义 + server.mjs publish 桩 | 已完成 | editor `2a01917` | gitignore 属预期（本地开发后端）；official 源真连 9456，离线回落种子 |

**editor 验证（子代理 E；主线提交前复验 build ✓）**：`pnpm build`（vue-tsc+vite）零错误；**dev-stub 全流程 Playwright 实测通过**——注册→API keys（掩码）→带凭据源→私包发布+安装→发布全流程→409 文案→unpublish tombstone→deprecate 横幅→dist-tags→排序。报告 `plan/reports/RG-P5-editor.md`（偏差清单 §3：api-key 走 HTTP 契约而非插件 client 等）。

## R-P6 — Docs、部署、收尾

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| F-R-1 | 文档清单（en+zh）：发布指南 / marketplace 改写 / 协议人读版 / 版本矩阵 | 已完成 | Docs `4f3f223` | 14.publishing.md（注册/命名空间/向导六步/规则表/撤回弃用/自建指南）；12.marketplace.md 改写（凭据源/0.10 硬断裂/静态源冻结续服）；规范页 3.api/02.registry-protocol.md；**版本矩阵是 builder 生成页——手写段走 api-examples + sync 脚本 append_raw 通道**；3.first-script 补发布链接 |
| F-R-2 | Dockerfile + 生产环境清单 + 部署 runbook | 已完成 | registry `3b3e694` | multi-stage node:22-alpine + migrate-on-boot entrypoint + HEALTHCHECK；docs/deploy.md（env 表/备份/限流多副本注意/minio 环境限制）；.gitattributes 强制 sh/Dockerfile LF |
| F-R-3 | 官方示例包经 editor 发布 UI 手工重新发布 | **手动待办** | — | 需运行栈+账号（5 个官方包：coord_hud/greeter/join_welcome/price_api/quick_kit）；发布即顺带全流程验收；见终局手动项清单 |
| F-R-4 | Schema 同步检查 + 官方源链退役 | 已完成 | registry `3b3e694` + Docs `4f3f223` | CI 首步 `node scripts/check-schema.mjs` 实跑通过（vendored==Docs canonical；生产建议 SCHEMA_REMOTE_URL pin commit）；**源链冻结而非删除**（U-R11 口径：≤0.9 断供保护）：registry.json 头注+generate-marketplace.mjs FROZEN 段+冻结生成器实跑零行为影响；docs.yml 部署步骤保留（部署侧提醒在 RG-P6-docs.md） |

## R-P3 — 发现与治理（2026-12-07）

| ID | 任务 | 状态 | 提交 | 备注 |
| --- | --- | --- | --- | --- |
| RG-3-1 | search（pg_trgm+downloads 权重、四排序、分页）+ /users/:u/packages + /-/v1/me/packages | 已完成 | `git log -1`（本段提交） | 0002 迁移：pg_trgm + packages 反规范化列（title/description/keywords/author/unpublished_at）+ GIN 索引 + 存量回填，逐句 IF [NOT] EXISTS 幂等；中文命中走 ILIKE 候选路径；搜索卡片逐字段满足 mod `RegistrySearch.java` 严格解析（**latestVersion 恒存在=私包/tombstone 排除出候选**）；throttler v6 模块级命名桶（search 60/分/IP、report 5/天/IP，429 契约体） |
| RG-3-2 | deprecate + unpublish（72h 窗口、`depended_on`、整包 tombstone） | 已完成 | 同上 | 72h 409 unpublished_window + admin 例外；dependencies 与 services 分开做 range 命中断言；最后版本撤回=dist-tags 清空+unpublishedAt+名字不释放+同版本恒 409+**owner 新版本可复活**（protocol.md 差异清单）；卡片镜像 latest 弃用；修真 bug：node-postgres 把 JS 数组渲染成 PG 数组字面量，jsonb 须 stringify 后写 |
| RG-3-3 | report + admin 端点 + 简单管理页 | 已完成 | 同上 | /admin/* 全挂 RequireAdminGuard（401/403 forbidden/403 banned 三态矩阵专测；禁自封）；强删版本无 72h 但 depended_on 保护与 owner 同一套；单文件 HTML 控制台（Bearer 驱动 JSON 端点） |
| RG-3-4 | Swagger /api-docs 收口 + docs/protocol.md | 已完成 | 同上 | Swagger 抽 `registry/swagger.setup.ts`（main.ts 仅追加调用，[AUTH-MOUNT] 未动）；protocol.md 固化协议+与设计 §7 的 10 条差异清单；registry-info search/deprecate 翻 true（连带修 3 处 P0 断言）；测试 boot 钩子加 30s 超时消并行 flake |

**终局验证（主线，2026-12-07）**：带库全量 `lint/typecheck/test/build` → **12 suites / 208 tests 全过**；`node dist/main.js` 冒烟：registry-info 四能力位（search/distTags/deprecate=true、privatePackages=false 按官方口径）、search 实命中测试期中文描述包（pg_trgm 真实工作）、/api-docs-json 200、未鉴权 /admin/users 401。迁移 0002 干净库+重放两路验证。报告 `plan/reports/RG-P3.md`。

## 终局审计（全部 Phase 对照）

| 阶段 | 任务数 | 状态 | 提交 |
| --- | --- | --- | --- |
| R-P0 启动与 spike | RG-0-1..3 | 全部已完成 | registry `71459cd` |
| R-P1 账号与鉴权 | RG-1-1..5 | 全部已完成 | registry `d2ca0d5`（波次合并提交） |
| R-P2 包核心 | RG-2-1..4 | 全部已完成 | registry `d2ca0d5` |
| R-P3 发现与治理 | RG-3-1..4 | 全部已完成 | registry（本段提交） |
| R-P4 mod 端 | M-R-1..7 | 全部已完成 | mod `0a830a8`（0.10.0，1827 用例 0 失败） |
| R-P5 editor | E-R-1..5 | 全部已完成 | editor `2a01917`（build 零错+Playwright 全流程） |
| R-P6 Docs/部署 | F-R-1/2/4 已完成；F-R-3 手动 | 见上 | Docs `4f3f223` + registry `3b3e694` |

**手动/真机项清单（开发完成，验收归用户）**：
1. GitHub OAuth 真流（需真实 GitHub OAuth App 与外网；接线与回调路径已 e2e 断言）
2. F-R-3：5 个官方示例包经 editor 发布 UI 手工重发布（发布即全流程验收）
3. editor 对真机的 Playwright 走查（对 dev-stub 已全流程实测；真机=连 0.10.0 mod 实例）
4. mod 0.10 jar 在游戏内对真 registry 的市场全链路（mod 集成测试已用协议同构 stub 覆盖）
5. 本机 docker 镜像源对 minio 401（dev 便利项；e2e 用进程内 S3 桩同代码路径；生产直接用云 S3 不受影响）
6. 部署上云（云厂商/域名/CDN 是运营决定，B-R15）；多副本部署需把限流换共享存储（deploy.md 已注明）
7. 各仓 push origin（沿用项目惯例：推送由用户决定）

## 后续 Phase（进行中）

- R-P3 发现与治理（RG-3-1…RG-3-4）：**进行中**（子代理，registry 仓）
- R-P6 Docs/部署（F-R-1…F-R-4）：**文档部分进行中**（Docs 仓代理）；registry 侧 Dockerfile/CI Schema 同步/runbook 由主线波 3 执行。任务定义见方案 §13。
