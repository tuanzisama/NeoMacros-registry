# RG-P1 · 账号与鉴权（RG-1-1…RG-1-5）报告

日期：2026-12-07 · 前置：RG-0-2（71459cd，规约见 plan/reports/RG-P0-auth.md 附录 A）
环境：compose pg 54329（域表迁移已就绪；账号表由套件 `ensureAuthTables` 幂等建立）
验收命令：`DATABASE_URL=postgres://registry:registry@127.0.0.1:54329/registry mise x pnpm@12.25.1 -- pnpm -C /c/Projects/fabric-mod/NeoMacros-registry lint typecheck test build`（test script 已内嵌 NODE_OPTIONS=--experimental-vm-modules）

## 结论速览

| ID | 任务 | 状态 | 最小复现（`test/auth.e2e-spec.ts` 用例名） |
| --- | --- | --- | --- |
| RG-1-1 | username 可用性端点 + GitHub OAuth 回调约定/接线 + 首次改名窗口 | ✅ | `RG-1-1: GET /-/v1/username-available — free true, taken/invalid/missing false` · `RG-1-1: POST /-/v1/me/username — rename inside the window (zero packages)` · `RG-1-1: rename window closes once the namespace owns a package (409 rename_window_closed)` · `RG-1-1: GitHub OAuth wiring — mapProfileToUser slugifies the handle against the db` · `RG-1-1: GitHub OAuth callback path — better-auth routes /api/auth/callback/github (not /oauth/github/callback)` |
| RG-1-2 | api-key 插件自带 HTTP 端点核验 +「只显示一次」口径 | ✅ | `RG-1-2: api-key plugin HTTP endpoints (session) — create/list/delete; list never returns the plaintext key` |
| RG-1-3 | 封禁语义（login/whoami/api-key 403 banned） | ✅ | `RG-1-3: banned user — login 403 banned, api key whoami 403 banned` |
| RG-1-4 | ADMIN_BOOTSTRAP_EMAIL 引导 + requireAdmin 守卫 helper | ✅ | `RG-1-4: ADMIN_BOOTSTRAP_EMAIL user promoted to role=admin during onModuleInit` · `RG-1-4: bootstrapAdminUser reports missing for an unregistered email (warn path…)` · `RG-1-4: RequireAdminGuard — admin key passes, user key 403 forbidden, garbage 401` |
| RG-1-5 | 限流 login 10/10min/IP · sign-up 5/h/IP（429 rate_limited） | ✅ | `RG-1-5: login rate limit — 10/10min/IP, 11th attempt 429 rate_limited` · `RG-1-5: sign-up rate limit — 5/hour/IP at the express mount, 6th 429 rate_limited` |

auth 套件 **28/28 全绿**（含 P0 回归 12 例）。全仓 battery：lint ✓、build ✓、test 8 suites（B 的 registry/health/manifest/tarball/semver 共 99 例 + auth 28 例全过）；typecheck 与 `publish.e2e-spec.ts` 的波动来自 **R-P2 并行在制品**（见文末「并行干扰」）。

---

## RG-1-1 username / OAuth / 改名窗口

- **GET /-/v1/username-available?username=** → `{available:boolean}`：非法 slug / 已占用 / 缺参一律 `false`（编辑器只需灰掉提交钮，不给原因，防枚举）。校验同注册：`^[a-z0-9_]{1,64}$`（与 mod SLUG_PATTERN 同源，导出 `USERNAME_PATTERN`）。
- **首次改名窗口 POST /-/v1/me/username {username}**（Bearer api-key）：
  - 允许条件：key 有效 → owner 存在且未封禁 → slug 合法 → 未被他人占用（`username != self`）→ **`packages` 表名下 0 条**（按 migration 的 `owner_user_id` 列查）。
  - 契约体：400 `invalid_username` / 409 `username_taken` / 409 `rename_window_closed` / 401 `unauthorized` / 403 `banned`。改名同时写 `username` + `displayUsername`（插件两列语义一致）。
  - 实现说明：直接 Kysely UPDATE user 行——username 插件的 `immutableUsername` 只锁 better-auth 自带的 update-user 端点；本端点是设计 §4.1 的自有改名路径，绕过属预期。改名成功后旧 username 的登录立即失效（有 e2e）。
  - 边界口径：改名回自己当前名字 = 200 空操作（设计未禁止；但窗口会被消耗——R-P5 编辑器应在表单层提示）。
- **GitHub OAuth**：
  - **回调路径修正**：任务文本假设 `/api/auth/oauth/github/callback`，实测 better-auth 1.7.29 的真实路由是 `getOAuthCallbackPath()` 默认 `/callback/{providerId}`（github provider 未设 `callbackPath`）→ **注册到 GitHub OAuth App 的回调 URL = `BETTER_AUTH_URL + /api/auth/callback/github`**（导出常量 `GITHUB_CALLBACK_PATH`；e2e 断言真路径被 better-auth 路由、伪路径 404）。GitHub App 配置处若照抄任务文本会回调 404，请以修正后的为准。
  - **编辑器侧必须走 redirect flow**：`GET /api/auth/sign-in/social?provider=github&callbackURL=<editor 回跳页>` → 302 到 GitHub → GitHub 打上面的回调 → better-auth 校验后 302 回 `callbackURL`。数据面仍走 api-key（editor 拿 session 后自行 createApiKey 或后续由 /-/v1/login 兑换）。
  - **首登 username 落库**：`socialProviders.github.mapProfileToUser`（async）用 `slugifyGithubLogin(profile.login)`（小写、非法字符→`_`、边缘 `_` 修剪、≤64、空→`user`）+ `pickFreeUsername`（`base`→`base_2`…`base_99`→随机尾）查库防冲突，写入 `username`+`displayUsername`。邮箱注册路径不受影响（自带 username）。纯函数与查库去重各有用例；OAuth 真流受外网限制，按台账口径降级为接线验证 + 手动项（真流手动项：配置真实 GITHUB_CLIENT_ID/SECRET 后走一次登录，确认 user.username 为 slug 化 handle）。

## RG-1-2 api-key HTTP 管理端点

better-auth api-key 插件自带端点全部 session 鉴权，e2e 用 sign-in 后的 cookie 走通：

- `POST /api/auth/api-key/create` `{name}` → 200 `{key:"neom_…", id, …}`——**明文 key 只在 create 响应出现一次**。
- `GET /api/auth/api-key/list` → `{apiKeys:[…], total}`。**实测每行根本没有 `key` 字段（连哈希都不回）**，只有 `start`（含前缀的前 6 字符，如 `neom_X`）与 `prefix`——「只显示一次」是**服务端强制**的，比预期（以为回哈希）更强。**R-P5 editor 对策：不需要任何客户端规避；列表 UI 直接用 `start`/`prefix` 展示识别信息即可，无泄露面。**
- `POST /api/auth/api-key/delete` `{keyId}` → 200；撤销后该 key 打 `/-/whoami` → 401 unauthorized（有 e2e）。

## RG-1-3 封禁语义

- `user.banned=true` 时：`/-/v1/login`（凭据正确）→ **403 `{"error":{"code":"banned"}}`**（区别于 401 invalid_credentials，任务口径）；`/-/whoami` 持其 key → **403 banned**（verifyApiKey 通过后按 owner 复核）；`RequireAdminGuard` 同口径（403 banned）。
- e2e 直接 `UPDATE "user" SET banned=true`（独立 ban 用户，不复用主用户避免顺序污染）。

## RG-1-4 admin 引导 + 守卫

- `bootstrapAdminUser(db, email)`（`src/modules/auth/admin-bootstrap.ts`）：email 存在且 role≠admin → 提 `role=admin`（返回 `promoted`）；已是 admin → `already-admin`；**不存在 → `missing` + log warn，不建号**。幂等。
- `AuthModule implements OnModuleInit`：`ADMIN_BOOTSTRAP_EMAIL` 非空即执行。e2e 在 app.init 前 pre-seed 该 email 用户行，验证真实 onModuleInit 提升路径 + 直接调函数验证 missing 路径（不落行）。**重启语义**：先注册后重启也会提升（warn 文案已写明）；多副本下每副本都会跑一遍，幂等无害。
- `RequireAdminGuard`（`src/modules/auth/require-admin.guard.ts`，R-P3 admin 模块用）：Bearer → verifyApiKey → 查 owner → banned 403 / role≠admin 403 `forbidden` / 否则放行。**用法**：消费模块 `imports: [AuthModule]`（取 AUTH token；DB 全局），路由上 `@UseGuards(RequireAdminGuard)`——guard 不注册为 provider 也不 export（Nest 会在路由模块上下文内即时实例化并解析依赖；export 一个非 provider 会启动报错，P1 实测踩过）。DI 显式 `@Inject(AUTH)`/`@Inject(DB)`（tsx 无 metadata 规约）。e2e 用运行期构建的探针控制器（lazy import guard + 编程式挂 decorators）验证 200/403/401 三分支。

## RG-1-5 限流

- **/-/v1/login（Nest 路由）**：`@nestjs/throttler` v6.8 定向启用——`ThrottlerModule.forRoot({throttlers:[{name:'default',ttl:600_000,limit:10}]})`（AuthModule 内，**非全局 APP_GUARD**），LoginController `@UseGuards(ContractRateLimitGuard)` + `@Throttle({default:{limit:10,ttl:600_000}})`。`ContractRateLimitGuard` 仅重写 `throwThrottlingException` → **429 `{"error":{"code":"rate_limited"}}`**（默认 ThrottlerException 体不符契约）。e2e：同 IP 连打 10 次 401，第 11 次 429（独立 app 实例 = 独立存储，避免污染主套件预算）。
- **sign-up（/api/auth/sign-up/email，better-auth express 层——Nest 装饰器不可见）**：`mount.ts` 内置**固定窗口内存限流器**（`createFixedWindowRateLimiter`，无新依赖；每次 mount 闭包独立），仅匹配 `POST /api/auth/sign-up/email`，5 次/小时/IP，超限 429 同契约体。e2e：5 次 200 → 第 6 次 429。
  - **备选方案说明**：better-auth 自带 `rateLimit` 配置能覆盖其全部端点，但 429 响应体不是我们的契约形状且不便按单路径定制，故弃用；express-rate-limit 等价但引新依赖，`createFixedWindowRateLimiter`（~30 行）已覆盖。**缺依赖：无**。
  - **遗留**：内存态=单副本口径；多副本/重启清零是可接受的 R-P1 简化，R-P6 部署时若多副本需换共享存储（throttler 支持 Redis storage 注入，接口已留好——guard/limiter 各一处实现点）。

## 契约与实现要点（给后续任务）

- 显式 `@Inject(...)` 规约贯穿（AuthModule 模块类构造器、两控制器、guard）。
- better-auth plugins 数组保持内联（提出去加注解会抹掉字面量类型，auth.api 端点推断塌缩——P0 已踩，R-P1 复验）。
- better-auth 会在**应用层**填 `role`/`banned` 的 defaultValue，**DB 列无默认**——直接 SQL/Kysely 插 user 行必须显式给 `role:'user', banned:false`（e2e pre-seed 踩过）。
- 测试三实例隔离：主 app（回归+功能）、admin 探针 app（独立 module 容器，imports 含 AuthModule）、限流 app（独立 module 容器 = 独立 throttler 存储 + 独立 mount 限流闭包）。主 app 的 login 请求总数刻意压在 10/10min 预算内（rename/admin 用例改用 `auth.api.createApiKey` 铸 key，不走 login）。
- 测试数据卫生：pre-seed 的 bootstrap admin 行 afterAll 删除；probe packages 行 try/finally 删除；其余用户带 per-run suffix 不清理（dev 库可接受）。

## 遗留 / 移交

- OAuth 真流（外网）手动项：见 RG-1-1。
- 限流多副本共享存储：R-P6。
- 改名回自己名字会消耗一次性窗口：如需阻止，加一条 `username === current` 400 分支（一行改动，设计未裁定故未加）。
- `ContractRateLimitGuard` 目前只挂在 login 与 me/username；RG-2-1 的 publish 20/天/用户请在 Packages 模块复用同一 guard + `@Throttle`。

## 验收（最终一次全仓 battery，2026-12-07 11:4x）

```
DATABASE_URL=postgres://registry:registry@127.0.0.1:54329/registry
pnpm lint    → exit 0
pnpm typecheck → exit 0
pnpm test    → exit 0；8 suites：7 PASS（含 auth.e2e 28/28，全仓 99 passed）+ 1 SKIPPED
pnpm build   → exit 0
```

SKIPPED 的是 R-P2 的 `test/publish.e2e-spec.ts`（45 例，其自带 `describe.skipIf` 门控——依赖 S3/MinIO 等其前置条件，非本任务范围；exit 0）。无 DATABASE_URL 时本 auth 套件整体 skip（P0 机制保持，`pnpm test` 仍 0 失败）。
小噪音备注：jest 偶发 "did not exit one second after…"/worker force-exit 警告（异步收尾延迟），**exit code 恒为 0**，不影响 CI。

## 并行干扰记录（2026-12-07 11:19–11:38，已消解）

期间 R-P2（agent C）在 `src/common/**`、`src/modules/packages/**`、`test/publish.e2e-spec.ts` 上活跃开发，曾造成：typecheck TS7016（缺 @types/semver）、auth 套件 ts-jest 全 graph 编译失败、publish.e2e-spec 套件级失败。已验证与 auth 模块无关：`tsc` 以只含 `src/modules/auth + src/db + src/config + test/auth-tables` 的临时 config 通过（exit 0）。轮询至 11:38 R-P2 自行修复收敛，最终 battery 全绿（见上）。
